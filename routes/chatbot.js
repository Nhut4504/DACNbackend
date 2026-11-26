const express = require('express');
const router = express.Router();
const { generateChatResponse } = require('../services/aiChatService');

// Endpoint: POST /api/chatbot
router.post('/', async (req, res) => {
  try {
    const { message } = req.body;
    
    if (!message) {
      return res.status(400).json({ error: "Thiếu nội dung tin nhắn" });
    }

    // Chuyển tin nhắn của khách cho Service xử lý
    const reply = await generateChatResponse(message);
    
    // Trả câu trả lời của AI về cho web
    res.json({ reply });
  } catch (error) {
    res.status(500).json({ error: "Lỗi kết nối máy chủ AI" });
  }
});

module.exports = router;