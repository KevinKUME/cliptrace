const User = require('../models/User');

/**
 * Check if user has premium subscription
 * Looks up in database - NOT client-side
 * Attaches isPremium boolean to req.user
 */
async function checkPremium(req, res, next) {
  if (!req.user) {
    // Anonymous user - definitely not premium
    req.isPremium = false;
    req.userPlan = 'free';
    return next();
  }

  try {
    // Find or create user in database
    let user = await User.findOne({ firebaseUid: req.user.uid });

    if (!user) {
      // First time user - create free account
      user = await User.create({
        firebaseUid: req.user.uid,
        email: req.user.email,
        name: req.user.name,
        plan: 'free',
        searchesToday: 0,
        lastSearchDate: new Date()
      });
    }

    // Check if daily search count needs reset
    const today = new Date().toDateString();
    const lastSearch = user.lastSearchDate?.toDateString();

    if (lastSearch !== today) {
      user.searchesToday = 0;
      user.lastSearchDate = new Date();
      await user.save();
    }

    // Attach to request
    req.isPremium = user.plan === 'premium';
    req.userPlan = user.plan;
    req.userRecord = user; // Full user record for updates

    next();
  } catch (err) {
    console.error('[premium] Database error:', err.message);
    // Fail safe - treat as free user
    req.isPremium = false;
    req.userPlan = 'free';
    next();
  }
}

/**
 * Middleware to require premium for a route
 */
function requirePremium(req, res, next) {
  if (!req.isPremium) {
    return res.status(403).json({
      success: false,
      error: 'Premium subscription required',
      upgradeUrl: '/#pricing'
    });
  }
  next();
}

module.exports = { checkPremium, requirePremium };
