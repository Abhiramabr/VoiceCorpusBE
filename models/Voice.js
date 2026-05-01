const mongoose = require("mongoose");

const voiceSchema = new mongoose.Schema({
  name: String,
  age: Number,
  text: String,
  audioUrl: String,
  audioPublicId: String,
  createdAt: {
    type: Date,
    default: Date.now
  }
});

module.exports = mongoose.model("Voice", voiceSchema);
