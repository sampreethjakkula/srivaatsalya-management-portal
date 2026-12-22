const mongoose = require('mongoose');

const studentSchema = new mongoose.Schema({
  id: {
    type: String,
    required: true,
    unique: true,
    trim: true,
    uppercase: true,
    index: true
  },
  name: {
    type: String,
    required: true,
    trim: true
  },
  course: {
    type: String,
    default: ''
  },
  year: {
    type: String,
    default: ''
  },
  campus: {
    type: String,
    default: ''
  },
  dob: {
    type: String,
    default: ''
  },
  gender: {
    type: String,
    default: ''
  },
  father: {
    type: String,
    default: ''
  },
  mother: {
    type: String,
    default: ''
  },
  phone: {
    type: String,
    default: ''
  },
  school: {
    type: String,
    default: ''
  },
  transport: {
    type: Boolean,
    default: false
  },
  att: {
    type: Number,
    default: null
  },
  pass: {
    type: String,
    default: 'pass123'
  },
  results: {
    type: Array,
    default: []
  }
}, { timestamps: true });

// Compound indexes for fast searching and filtering under heavy load
studentSchema.index({ campus: 1, course: 1, year: 1 });

module.exports = mongoose.model('Student', studentSchema);
