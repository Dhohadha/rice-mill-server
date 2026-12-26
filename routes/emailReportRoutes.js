const express = require('express');
const router = express.Router();
const { verifyToken } = require('../middleware/auth');
const UserSettings = require('../models/UserSettings');
const { processDailyEmailExport } = require('../services/emailService');
const { getISTMidnight } = require('../services/reportService');

// 1. GET /api/email-reports/status -> Returns current settings
router.get('/status', verifyToken, async (req, res) => {
  try {
    const rawEmail = req.user.email;
    const normalizedEmail = rawEmail.toLowerCase();
    const settings = await UserSettings.findOne({ userEmail: { $in: [rawEmail, normalizedEmail] } }).lean();

    res.json({
      isEmailReportEnabled: !!(settings && settings.isEmailReportEnabled),
      reportEmail: settings ? settings.reportEmail : null
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. POST /api/email-reports/save -> Save Email settings
router.post('/save', verifyToken, async (req, res) => {
  try {
    const normalizedEmail = req.user.email.toLowerCase();
    const { isEmailReportEnabled, reportEmail } = req.body;

    const settings = await UserSettings.findOneAndUpdate(
      { userEmail: { $in: [req.user.email, normalizedEmail] } },
      { 
        $set: { 
          userEmail: normalizedEmail,
          isEmailReportEnabled: !!isEmailReportEnabled, 
          reportEmail: reportEmail ? reportEmail.trim() : null 
        } 
      },
      { upsert: true, returnDocument: 'after' }
    ).lean();

    console.log(`✅ [Email Settings] Updated for ${normalizedEmail}: enabled=${settings.isEmailReportEnabled}, email=${settings.reportEmail}`);
    res.json({ 
      success: true, 
      isEmailReportEnabled: settings.isEmailReportEnabled,
      reportEmail: settings.reportEmail 
    });
  } catch (err) {
    console.error('❌ Email Settings Save Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// 3. POST /api/email-reports/test-export -> Manual Trigger
router.post('/test-export', verifyToken, async (req, res) => {
  try {
    const normalizedEmail = req.user.email.toLowerCase();
    const { deviceId, date } = req.body || {};

    const targetDate = date
      ? getISTMidnight(new Date(date))
      : getISTMidnight(new Date(Date.now() - 24 * 60 * 60 * 1000));

    // Call processDailyEmailExport with forceSend = true to bypass isEmailReportEnabled check
    const result = await processDailyEmailExport(normalizedEmail, targetDate, true, deviceId);

    if (!result.success) {
      return res.status(400).json(result);
    }

    res.json(result);
  } catch (err) {
    console.error('❌ Test Email Export Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
