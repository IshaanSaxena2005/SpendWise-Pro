const { handleAIChat } = require('../services/aiChatService');
const { isValidUuidV4 } = require('../services/aiAgentService');

const chat = async (req, res) => {
  try {
    // Always derive user ID from authenticated JWT — never trust frontend user_id
    const userId = req.user.id;
    const { query, conversationHistory, idempotencyKey, idempotency_key } = req.body;
    
    if (!query) {
      return res.status(400).json({ success: false, message: 'Query is required.' });
    }

    // Extract client-provided idempotency key from body or headers
    const clientRequestId = idempotencyKey || idempotency_key || req.headers['idempotency-key'] || req.headers['x-idempotency-key'] || null;

    // Validate client UUID format if supplied
    if (clientRequestId && !isValidUuidV4(clientRequestId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid idempotency_key. A valid UUID v4 is required.',
      });
    }

    // Validate and sanitize conversation history (bounded: last 6 messages,
    // 500 chars each) — user-scoped context only lives in the request.
    let history = [];
    if (Array.isArray(conversationHistory) && conversationHistory.length > 0) {
      history = conversationHistory
        .filter(m => m && typeof m.role === 'string' && typeof m.content === 'string')
        .slice(-6)
        .map(m => ({
          role: m.role === 'user' ? 'user' : 'ai',
          content: String(m.content).slice(0, 500),
        }));
    }
    
    // Pass userEmail for demo-account checks inside the agent path.
    // The email is always sourced from the validated JWT, never the request body.
    const userEmail = req.user.email || null;
    const response = await handleAIChat(userId, query, history, userEmail, clientRequestId);

    // Agent tool calls return a structured object; plain chat returns a string.
    if (response && typeof response === 'object' && typeof response.response === 'string') {
      return res.json({
        success: true,
        response: response.response,
        actionExecuted: response.actionExecuted || null,
        requiresDataRefresh: response.requiresDataRefresh || false,
      });
    }
    res.json({ success: true, response });
  } catch (err) {
    // Log the technical detail server-side; return a generic message so no
    // internals (stack, SQL, Gemini errors) ever reach the client.
    console.error('[AI Chat] chat handler failed:', err.message);
    res.status(500).json({ success: false, message: 'Something went wrong. Please try again in a moment.' });
  }
};

module.exports = {
  chat,
};
