const express = require('express');
const axios = require('axios');
const router = express.Router();
const { verifyFirebaseToken } = require('../middleware/auth');
const User = require('../models/User');

// ─── POST /api/verify-payment ───────────────────────────────────────────────
router.post('/', verifyFirebaseToken, async (req, res) => {
  const { provider, reference, userId } = req.body;

  // Verify user matches token
  if (userId !== req.user.uid) {
    return res.status(403).json({ 
      success: false, 
      error: 'User mismatch' 
    });
  }

  if (!reference) {
    return res.status(400).json({
      success: false,
      error: 'Transaction reference required'
    });
  }

  try {
    let verified = false;
    let paymentData = null;

    if (provider === 'flutterwave') {
      // Verify with Flutterwave API
      const response = await axios.get(
        `https://api.flutterwave.com/v3/transactions/${reference}/verify`,
        {
          headers: { 
            Authorization: `Bearer ${process.env.FLUTTERWAVE_SECRET_KEY}` 
          },
          timeout: 10000
        }
      );

      const data = response.data;

      if (data.status === 'success' && data.data) {
        const tx = data.data;
        // Verify amount is at least $4 USD
        const amountValid = tx.currency === 'USD' 
          ? tx.amount >= 4 
          : tx.amount >= tx.currency === 'NGN' ? 6000 : 4; // Rough conversion

        verified = tx.status === 'successful' && amountValid;
        paymentData = tx;
      }
    } else {
      return res.status(400).json({
        success: false,
        error: 'Unknown payment provider'
      });
    }

    if (verified) {
      // Update user to premium
      const user = await User.findOneAndUpdate(
        { firebaseUid: userId },
        { 
          plan: 'premium',
          subscriptionId: reference,
          subscriptionDate: new Date(),
          // Set expiry 30 days from now (monthly subscription)
          subscriptionExpiry: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
        },
        { upsert: true, new: true }
      );

      console.log(`[payment] User ${userId} upgraded to premium`);

      return res.json({ 
        success: true, 
        plan: 'premium',
        expiry: user.subscriptionExpiry
      });
    } else {
      return res.status(400).json({ 
        success: false, 
        error: 'Payment verification failed. Amount or status mismatch.' 
      });
    }

  } catch (err) {
    console.error('[payment] Verification error:', err.message);
    return res.status(500).json({ 
      success: false, 
      error: 'Payment verification failed. Please contact support.' 
    });
  }
});

module.exports = router;
