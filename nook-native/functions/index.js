// functions/index.js
const functions = require("firebase-functions");
const admin = require("firebase-admin");
const Razorpay = require("razorpay");
const crypto = require("crypto");

admin.initializeApp();
const db = admin.firestore();

// Razorpay client using env config
const razorpay = new Razorpay({
  key_id: functions.config().razorpay.key_id,
  key_secret: functions.config().razorpay.key_secret,
});

/**
 * createRazorpayOrder (callable)
 * Frontend sends:
 * - amount: number (IN PAISE, e.g. ₹599 -> 59900)
 * - items: [{ productId, qty, price }]
 * - userId: string (optional)
 * - shippingAddress: object (optional)
 */
exports.createRazorpayOrder = functions.https.onCall(async (data, context) => {
  const { amount, items, userId, shippingAddress } = data;

  if (!amount || !Array.isArray(items) || items.length === 0) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "amount and items are required"
    );
  }

  // Create Firestore order document first
  const orderRef = db.collection("orders").doc();
  const orderId = orderRef.id;

  const options = {
    amount, // in paise
    currency: "INR",
    receipt: orderId,
    payment_capture: 1,
  };

  try {
    // 1) Create Razorpay order
    const rpOrder = await razorpay.orders.create(options);

    // 2) Save initial order in Firestore
    await orderRef.set({
      items: items.map((item) => ({
        productId: item.productId,
        qty: item.qty,
        price: item.price,
      })),
      userId: userId || null,
      shippingAddress: shippingAddress || null,
      status: "pending",
      subtotal: amount,
      total: amount,
      payment: {
        razorpayOrderId: rpOrder.id,
        razorpayPaymentId: null,
        verified: false,
        status: "created",
      },
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    // 3) Return info to frontend
    return {
      orderId,
      razorpayOrderId: rpOrder.id,
    };
  } catch (err) {
    console.error("Error creating Razorpay order:", err);
    throw new functions.https.HttpsError(
      "internal",
      "Unable to create Razorpay order"
    );
  }
});

/**
 * verifyPayment (callable)
 * Frontend sends:
 * - orderId
 * - razorpay_order_id
 * - razorpay_payment_id
 * - razorpay_signature
 *
 * This will:
 * 1) Verify Razorpay signature
 * 2) Check stock for each product in the order
 * 3) Decrement stock atomically in a transaction
 * 4) Mark order as paid / failed
 */
exports.verifyPayment = functions.https.onCall(async (data, context) => {
  const {
    orderId,
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature,
  } = data;

  if (
    !orderId ||
    !razorpay_order_id ||
    !razorpay_payment_id ||
    !razorpay_signature
  ) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "Missing verification fields"
    );
  }

  // 1) Verify Razorpay signature
  const body = razorpay_order_id + "|" + razorpay_payment_id;
  const expectedSignature = crypto
    .createHmac("sha256", functions.config().razorpay.key_secret)
    .update(body.toString())
    .digest("hex");

  if (expectedSignature !== razorpay_signature) {
    console.error("Razorpay signature mismatch");

    await db.collection("orders").doc(orderId).set(
      {
        status: "failed",
        payment: {
          razorpayOrderId: razorpay_order_id,
          razorpayPaymentId: razorpay_payment_id,
          verified: false,
          status: "failed",
        },
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    throw new functions.https.HttpsError(
      "permission-denied",
      "Invalid payment signature"
    );
  }

  const orderRef = db.collection("orders").doc(orderId);

  // 2) Firestore transaction: check stock & decrement
  try {
    await db.runTransaction(async (tx) => {
      const orderSnap = await tx.get(orderRef);
      if (!orderSnap.exists) {
        throw new functions.https.HttpsError(
          "not-found",
          "Order document not found"
        );
      }

      const order = orderSnap.data();
      const items = order.items || [];

      // First pass: check stock for all items
      for (const item of items) {
        const productRef = db.collection("products").doc(item.productId);
        const productSnap = await tx.get(productRef);

        if (!productSnap.exists) {
          throw new functions.https.HttpsError(
            "not-found",
            `Product ${item.productId} not found`
          );
        }

        const product = productSnap.data();
        const currentStock = product.stock ?? 0;

        if (currentStock < item.qty) {
          // Not enough stock – abort
          throw new functions.https.HttpsError(
            "failed-precondition",
            `Not enough stock for product ${item.productId}`
          );
        }
      }

      // Second pass: decrement stock
      for (const item of items) {
        const productRef = db.collection("products").doc(item.productId);
        const productSnap = await tx.get(productRef);
        const product = productSnap.data();
        const currentStock = product.stock ?? 0;
        const newStock = currentStock - item.qty;

        tx.update(productRef, {
          stock: newStock,
          // unique thrift piece: hide once sold out
          ...(newStock <= 0 ? { isPublished: false } : {}),
        });
      }

      // Update order as paid & verified
      tx.update(orderRef, {
        status: "paid",
        payment: {
          razorpayOrderId: razorpay_order_id,
          razorpayPaymentId: razorpay_payment_id,
          verified: true,
          status: "paid",
        },
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });

    return { success: true };
  } catch (err) {
    console.error("verifyPayment transaction failed:", err);

    await orderRef.set(
      {
        status: "failed",
        payment: {
          razorpayOrderId: razorpay_order_id,
          razorpayPaymentId: razorpay_payment_id,
          verified: false,
          status: "failed",
        },
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    throw new functions.https.HttpsError(
      err.code || "internal",
      err.message || "Payment verification / stock check failed"
    );
  }
});
