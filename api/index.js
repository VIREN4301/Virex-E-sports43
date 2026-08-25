const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const admin = require("firebase-admin");

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.applicationDefault(),
  });
}

const db = admin.firestore();
const app = express();

app.use(cors({ origin: true }));

app.use((req, res, next) => {
  if (req.originalUrl === "/webhook/cashfree") {
    express.raw({ type: "*/*" })(req, res, next);
  } else {
    express.json()(req, res, next);
  }
});

const CASHFREE_APP_ID = process.env.CASHFREE_APP_ID || "";
const CASHFREE_SECRET_KEY = process.env.CASHFREE_SECRET_KEY || "";
const CASHFREE_WEBHOOK_SECRET = process.env.CASHFREE_WEBHOOK_SECRET || CASHFREE_SECRET_KEY;
const CASHFREE_ENV = process.env.CASHFREE_ENV || "SANDBOX";

const CASHFREE_BASE_URL =
  CASHFREE_ENV.toUpperCase() === "PRODUCTION"
    ? "https://api.cashfree.com/pg"
    : "https://sandbox.cashfree.com/pg";

const authenticateUser = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Unauthorized: Missing or malformed token" });
  }

  const idToken = authHeader.split("Bearer ")[1];
  try {
    const decodedToken = await admin.auth().verifyIdToken(idToken);
    req.user = decodedToken;
    next();
  } catch (error) {
    return res.status(401).json({ error: "Unauthorized: Invalid token" });
  }
};

const generateReferralCode = (uid) => {
  const hash = crypto.createHash("md5").update(uid + Date.now().toString()).digest("hex");
  return hash.substring(0, 8).toUpperCase();
};

app.post("/auth/signup", authenticateUser, async (req, res) => {
  try {
    const uid = req.user.uid;
    const { username, email, referralCode } = req.body;

    if (!username || !email) {
      return res.status(400).json({ error: "Missing required fields: username, email" });
    }

    const userRef = db.collection("users").doc(uid);
    const userDoc = await userRef.get();

    if (userDoc.exists) {
      return res.status(200).json({ message: "User already exists", user: userDoc.data() });
    }

    const newReferralCode = generateReferralCode(uid);

    const newUser = {
      username,
      email,
      wallet: 0,
      totalXP: 0,
      joinedMatches: [],
      referralCode: newReferralCode,
      referredBy: referralCode || null,
      matchesPlayed: 0,
      totalKills: 0,
      dailyStreak: 0,
      lastDailyReward: null,
      isVIP: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    await userRef.set(newUser);
    return res.status(201).json({ message: "User created successfully", user: newUser });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.post("/match/join", authenticateUser, async (req, res) => {
  try {
    const uid = req.user.uid;
    const { matchId, gameUids } = req.body;

    if (!matchId || !Array.isArray(gameUids) || ![1, 2, 4].includes(gameUids.length)) {
      return res.status(400).json({ error: "Invalid matchId or gameUids length (must be 1, 2, or 4)" });
    }

    const uniqueGameUids = [...new Set(gameUids)];
    if (uniqueGameUids.length !== gameUids.length) {
      return res.status(400).json({ error: "Duplicate gameUids in payload" });
    }

    await db.runTransaction(async (transaction) => {
      const matchRef = db.collection("matches").doc(matchId);
      const userRef = db.collection("users").doc(uid);
      const teamRef = matchRef.collection("teams").doc(uid);

      const matchDoc = await transaction.get(matchRef);
      if (!matchDoc.exists) {
        throw new Error("Match not found");
      }

      const matchData = matchDoc.data();
      if (matchData.status !== "upcoming") {
        throw new Error("Cannot join: Match status is not upcoming");
      }

      const requestedSlots = gameUids.length;
      if (matchData.joinedCount + requestedSlots > matchData.maxPlayers) {
        throw new Error("Match slots full");
      }

      const userDoc = await transaction.get(userRef);
      if (!userDoc.exists) {
        throw new Error("User profile not found");
      }

      const userData = userDoc.data();
      if (userData.wallet < matchData.entryFee) {
        throw new Error("Insufficient wallet balance");
      }

      const existingTeamDoc = await transaction.get(teamRef);
      if (existingTeamDoc.exists) {
        throw new Error("User already joined this match");
      }

      const teamsSnapshot = await transaction.get(matchRef.collection("teams"));
      teamsSnapshot.forEach((doc) => {
        const teamData = doc.data();
        if (teamData.gameUids) {
          teamData.gameUids.forEach((existingUid) => {
            if (gameUids.includes(existingUid)) {
              throw new Error(`gameUid ${existingUid} is already registered in another team`);
            }
          });
        }
      });

      transaction.update(userRef, {
        wallet: admin.firestore.FieldValue.increment(-matchData.entryFee),
        joinedMatches: admin.firestore.FieldValue.arrayUnion(matchId),
      });

      transaction.update(matchRef, {
        joinedCount: admin.firestore.FieldValue.increment(requestedSlots),
      });

      transaction.set(teamRef, {
        ownerUid: uid,
        ownerUsername: userData.username || "",
        gameUids: gameUids,
        joinedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      const txRef = db.collection("transactions").doc();
      transaction.set(txRef, {
        userId: uid,
        type: "MATCH_JOIN",
        amount: matchData.entryFee,
        status: "SUCCESS",
        matchId: matchId,
        timestamp: admin.firestore.FieldValue.serverTimestamp(),
      });
    });

    return res.status(200).json({ success: true, message: "Joined match successfully" });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

app.post("/rewards/daily", authenticateUser, async (req, res) => {
  try {
    const uid = req.user.uid;
    const rewardAmount = 10;

    await db.runTransaction(async (transaction) => {
      const userRef = db.collection("users").doc(uid);
      const userDoc = await transaction.get(userRef);

      if (!userDoc.exists) {
        throw new Error("User not found");
      }

      const userData = userDoc.data();
      const lastReward = userData.lastDailyReward;
      const now = Date.now();

      if (lastReward) {
        const lastTime = lastReward.toMillis ? lastReward.toMillis() : new Date(lastReward).getTime();
        const diffHours = (now - lastTime) / (1000 * 60 * 60);
        if (diffHours < 24) {
          throw new Error("Daily reward already claimed in the last 24 hours");
        }
      }

      transaction.update(userRef, {
        wallet: admin.firestore.FieldValue.increment(rewardAmount),
        dailyStreak: admin.firestore.FieldValue.increment(1),
        lastDailyReward: admin.firestore.FieldValue.serverTimestamp(),
      });

      const txRef = db.collection("transactions").doc();
      transaction.set(txRef, {
        userId: uid,
        type: "DAILY_REWARD",
        amount: rewardAmount,
        status: "SUCCESS",
        timestamp: admin.firestore.FieldValue.serverTimestamp(),
      });
    });

    return res.status(200).json({ success: true, message: "Daily reward claimed successfully" });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

app.post("/wallet/createOrder", authenticateUser, async (req, res) => {
  try {
    const uid = req.user.uid;
    const { amount } = req.body;

    if (!amount || typeof amount !== "number" || amount <= 0) {
      return res.status(400).json({ error: "Invalid amount" });
    }

    const orderId = `ORDER_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    const userRef = db.collection("users").doc(uid);
    const userDoc = await userRef.get();
    if (!userDoc.exists) {
      return res.status(404).json({ error: "User not found" });
    }
    const userData = userDoc.data();

    const cashfreePayload = {
      order_id: orderId,
      order_amount: amount,
      order_currency: "INR",
      customer_details: {
        customer_id: uid,
        customer_email: userData.email || "user@example.com",
        customer_phone: "9999999999",
      },
      order_meta: {
        return_url: `https://example.com/return?order_id={order_id}`,
      },
    };

    const response = await fetch(`${CASHFREE_BASE_URL}/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-version": "2022-09-01",
        "x-client-id": CASHFREE_APP_ID,
        "x-client-secret": CASHFREE_SECRET_KEY,
      },
      body: JSON.stringify(cashfreePayload),
    });

    const responseData = await response.json();

    if (!response.ok) {
      return res.status(response.status).json({
        error: "Cashfree order creation failed",
        details: responseData,
      });
    }

    await db.collection("transactions").doc(orderId).set({
      userId: uid,
      type: "DEPOSIT",
      amount: amount,
      status: "PENDING",
      orderId: orderId,
      timestamp: admin.firestore.FieldValue.serverTimestamp(),
    });

    return res.status(200).json({
      orderId: orderId,
      paymentSessionId: responseData.payment_session_id,
      cashfreeResponse: responseData,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.post("/wallet/withdraw", authenticateUser, async (req, res) => {
  try {
    const uid = req.user.uid;
    const { amount, upiId } = req.body;

    if (!amount || typeof amount !== "number" || amount <= 0 || !upiId) {
      return res.status(400).json({ error: "Invalid amount or upiId" });
    }

    await db.runTransaction(async (transaction) => {
      const userRef = db.collection("users").doc(uid);
      const userDoc = await transaction.get(userRef);

      if (!userDoc.exists) {
        throw new Error("User not found");
      }

      const userData = userDoc.data();
      if (userData.wallet < amount) {
        throw new Error("Insufficient wallet balance for withdrawal");
      }

      transaction.update(userRef, {
        wallet: admin.firestore.FieldValue.increment(-amount),
      });

      const txRef = db.collection("transactions").doc();
      transaction.set(txRef, {
        userId: uid,
        type: "WITHDRAWAL",
        amount: amount,
        upiId: upiId,
        status: "PENDING",
        timestamp: admin.firestore.FieldValue.serverTimestamp(),
      });
    });

    return res.status(200).json({ success: true, message: "Withdrawal request submitted" });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

app.post("/webhook/cashfree", async (req, res) => {
  try {
    const signature = req.headers["x-webhook-signature"];
    const timestamp = req.headers["x-webhook-timestamp"];

    if (!signature || !timestamp) {
      return res.status(400).send("Missing webhook headers");
    }

    const rawBody = req.body.toString("utf8");
    const dataToSign = timestamp + rawBody;
    const expectedSignature = crypto
      .createHmac("sha256", CASHFREE_WEBHOOK_SECRET)
      .update(dataToSign)
      .digest("base64");

    if (signature !== expectedSignature) {
      return res.status(400).send("Invalid signature");
    }

    const payload = JSON.parse(rawBody);
    const orderData = payload.data?.order;
    const paymentData = payload.data?.payment;

    if (!orderData || !orderData.order_id) {
      return res.status(400).send("Invalid payload format");
    }

    const orderId = orderData.order_id;
    const paymentStatus = paymentData ? paymentData.payment_status : payload.type;

    await db.runTransaction(async (transaction) => {
      const txRef = db.collection("transactions").doc(orderId);
      const txDoc = await transaction.get(txRef);

      if (!txDoc.exists) {
        throw new Error("Transaction record not found");
      }

      const txData = txDoc.data();

      if (txData.status !== "PENDING") {
        return;
      }

      if (paymentStatus === "SUCCESS") {
        const userRef = db.collection("users").doc(txData.userId);
        transaction.update(userRef, {
          wallet: admin.firestore.FieldValue.increment(txData.amount),
        });
        transaction.update(txRef, {
          status: "SUCCESS",
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      } else if (["FAILED", "USER_DROPPED", "CANCELLED"].includes(paymentStatus)) {
        transaction.update(txRef, {
          status: "FAILED",
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
    });

    return res.status(200).send("Webhook processed successfully");
  } catch (error) {
    return res.status(500).send(`Webhook error: ${error.message}`);
  }
});

app.post("/admin/match/distribute", authenticateUser, async (req, res) => {
  try {
    const { matchId, gameUid, rank, kills } = req.body;

    if (!matchId || !gameUid || typeof rank !== "number" || typeof kills !== "number") {
      return res.status(400).json({ error: "Missing required fields: matchId, gameUid, rank, kills" });
    }

    await db.runTransaction(async (transaction) => {
      const matchRef = db.collection("matches").doc(matchId);
      const matchDoc = await transaction.get(matchRef);

      if (!matchDoc.exists) {
        throw new Error("Match not found");
      }

      const matchData = matchDoc.data();

      const teamsRef = matchRef.collection("teams");
      const teamsSnapshot = await transaction.get(teamsRef);

      let targetTeamDoc = null;
      teamsSnapshot.forEach((doc) => {
        const teamData = doc.data();
        if (Array.isArray(teamData.gameUids) && teamData.gameUids.includes(gameUid)) {
          targetTeamDoc = { id: doc.id, ...teamData };
        }
      });

      if (!targetTeamDoc) {
        throw new Error(`Team containing gameUid ${gameUid} not found`);
      }

      const ownerUid = targetTeamDoc.ownerUid;
      const teamRef = teamsRef.doc(targetTeamDoc.id);

      const teamDocCurrent = await transaction.get(teamRef);
      if (teamDocCurrent.data().prizeDistributed) {
        throw new Error("Prize already distributed for this team");
      }

      const perKillRate = matchData.perKillRate || 0;
      const rankPrizes = matchData.rankPrizes || {};
      const rankPrize = rankPrizes[rank] || rankPrizes[rank.toString()] || 0;

      const totalPrize = kills * perKillRate + rankPrize;
      const calculatedXP = kills * 20 + 50;

      const userRef = db.collection("users").doc(ownerUid);
      const userDoc = await transaction.get(userRef);

      if (!userDoc.exists) {
        throw new Error("Owner user document not found");
      }

      transaction.update(userRef, {
        wallet: admin.firestore.FieldValue.increment(totalPrize),
        totalXP: admin.firestore.FieldValue.increment(calculatedXP),
        totalKills: admin.firestore.FieldValue.increment(kills),
        matchesPlayed: admin.firestore.FieldValue.increment(1),
      });

      transaction.update(teamRef, {
        prizeDistributed: true,
        distributedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      const txRef = db.collection("transactions").doc();
      transaction.set(txRef, {
        userId: ownerUid,
        type: "PRIZE_DISTRIBUTION",
        amount: totalPrize,
        xpEarned: calculatedXP,
        matchId: matchId,
        gameUid: gameUid,
        status: "SUCCESS",
        timestamp: admin.firestore.FieldValue.serverTimestamp(),
      });
    });

    return res.status(200).json({ success: true, message: "Prize and XP distributed successfully" });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
