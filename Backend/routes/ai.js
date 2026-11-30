const express = require('express');
const { chat } = require('../controllers/aiChatController');
const { categorize } = require('../controllers/categorizeController');
const { executeConfirmDelete, cancelDeleteToken } = require('../services/transactionDeleteService');
const authMiddleware = require('../middleware/authMiddleware');
const { aiChatLimiter, aiCategorizeLimiter } = require('../middleware/rateLimiters');

const router = express.Router();

router.post('/chat', authMiddleware, aiChatLimiter, chat);
router.post('/categorize', authMiddleware, aiCategorizeLimiter, categorize);

// POST /api/ai/transactions/confirm-delete – secure deletion endpoint
router.post('/transactions/confirm-delete', authMiddleware, async (req, res) => {
  const { confirm_token } = req.body;
  if (!confirm_token) {
    return res.status(400).json({ success: false, message: 'confirm_token required' });
  }
  try {
    const result = await executeConfirmDelete(req.user.id, req.user.email, { confirm_token });
    res.json(result);
  } catch (err) {
    console.error('[DeleteConfirmEndpoint] error:', err);
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

// POST /api/ai/transactions/cancel-delete – invalidate a pending deletion token
router.post('/transactions/cancel-delete', authMiddleware, async (req, res) => {
  const { confirm_token } = req.body;
  if (!confirm_token) {
    return res.status(400).json({ success: false, message: 'confirm_token required' });
  }
  try {
    const result = await cancelDeleteToken(req.user.id, confirm_token);
    res.json(result);
  } catch (err) {
    console.error('[DeleteCancelEndpoint] error:', err);
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

module.exports = router;
