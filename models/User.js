const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
  firebaseUid: {
    type: String,
    required: true,
    unique: true,
    index: true
  },
  email: {
    type: String,
    required: true,
    lowercase: true
  },
  name: {
    type: String,
    default: 'User'
  },
  plan: {
    type: String,
    enum: ['free', 'premium'],
    default: 'free'
  },
  // Payment tracking
  subscriptionId: String, // Flutterwave transaction reference
  subscriptionDate: Date,
  subscriptionExpiry: Date, // For time-based subscriptions

  // Rate limiting (server-side)
  searchesToday: {
    type: Number,
    default: 0
  },
  lastSearchDate: {
    type: Date,
    default: Date.now
  },
  totalSearches: {
    type: Number,
    default: 0
  },

  // Search history (optional, for recommendations)
  searchHistory: [{
    movieName: String,
    year: String,
    searchedAt: { type: Date, default: Date.now }
  }]
}, {
  timestamps: true // createdAt, updatedAt
});

// Index for rate limiting queries
userSchema.index({ lastSearchDate: 1 });

// Method to check if daily limit is exceeded
userSchema.methods.isLimitExceeded = function() {
  const today = new Date().toDateString();
  const lastSearch = this.lastSearchDate?.toDateString();

  // Reset if new day
  if (lastSearch !== today) {
    this.searchesToday = 0;
    this.lastSearchDate = new Date();
    return false;
  }

  // Premium users have no limit
  if (this.plan === 'premium') return false;

  // Free limit: 3 per day
  return this.searchesToday >= 3;
};

// Method to increment search count
userSchema.methods.incrementSearch = async function(movieData) {
  const today = new Date().toDateString();
  const lastSearch = this.lastSearchDate?.toDateString();

  if (lastSearch !== today) {
    this.searchesToday = 1;
    this.lastSearchDate = new Date();
  } else {
    this.searchesToday += 1;
  }

  this.totalSearches += 1;

  // Add to history (keep last 50)
  if (movieData) {
    this.searchHistory.unshift({
      movieName: movieData.movieName,
      year: movieData.year,
      searchedAt: new Date()
    });
    if (this.searchHistory.length > 50) {
      this.searchHistory = this.searchHistory.slice(0, 50);
    }
  }

  await this.save();
  return this.searchesToday;
};

module.exports = mongoose.model('User', userSchema);
