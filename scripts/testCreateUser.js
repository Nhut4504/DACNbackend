require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User');

const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/fashion-shop';

async function run() {
  try {
    await mongoose.connect(MONGODB_URI, { useNewUrlParser: true, useUnifiedTopology: true });
    const u = new User({
      name: 'Script User',
      email: 'plus+script@example.com',
      password: 'password123',
      phone: '0999988888',
      address: 'Somewhere'
    });
    await u.save();
    console.log('Created user', u);
    await mongoose.disconnect();
  } catch (err) {
    console.error('Create error:', err);
    try { await mongoose.disconnect(); } catch (e) {}
    process.exit(1);
  }
}

run();
