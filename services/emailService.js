const nodemailer = require('nodemailer');
const fs = require('fs');
const path = require('path');
const UserSettings = require('../models/UserSettings');
const User = require('../models/User');
const DailyUsage = require('../models/DailyUsage');
const MeterData = require('../models/MeterData');
const reportService = require('./reportService');

/**
 * Send an email with attachments
 */
async function sendMail({ to, subject, html, attachments }) {
  const host = (process.env.SMTP_HOST || '').trim();
  const port = parseInt(process.env.SMTP_PORT || '587', 10);
  const user = (process.env.SMTP_USER || '').trim();
  const rawPass = (process.env.SMTP_PASS || '').split('#')[0].trim();
  const pass = rawPass.replace(/\s+/g, '');

  if (!host || !user || !pass) {
    console.warn('⚠️ [SMTP] Environment variables not fully configured. Skipping mail dispatch.');
    return {
      success: false,
      smtpMissing: true,
      reason: 'SMTP credentials missing in server .env'
    };
  }

  try {
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000
    });

    const mailOptions = {
      from: `"Grid Pulse IoT Monitor" <${user}>`,
      to,
      subject,
      html,
      attachments
    };

    const info = await transporter.sendMail(mailOptions);
    console.log(`📧 [SMTP] Email sent successfully to ${to}: ${info.messageId}`);
    return { success: true, messageId: info.messageId };
  } catch (err) {
    console.error(`❌ [SMTP] Failed sending email to ${to}:`, err.message);
    return {
      success: false,
      smtpMissing: false,
      reason: err.message
    };
  }
}

let isEmailExportRunning = false;

/**
 * Main function: Generates Excel reports with embedded graphs and emails them to user
 */
async function processDailyEmailExport(userEmail, date, forceSend = false, requestedDeviceId = null) {
  if (isEmailExportRunning) {
    return {
      success: false,
      reason: 'An email export is already in progress. Please wait a few seconds and try again.'
    };
  }
  isEmailExportRunning = true;
  try {
  const normalizedEmail = String(userEmail || '').trim().toLowerCase();
  const settings = await UserSettings.findOne({
    userEmail: { $in: [userEmail, normalizedEmail] }
  }).lean();
  
  if (!settings && !forceSend) {
    console.log(`⚠️ [Email Export] Skipped for ${normalizedEmail}: No settings found.`);
    return { success: false, reason: 'UserSettings not found' };
  }

  if (settings && !settings.isEmailReportEnabled && !forceSend) {
    console.log(`⚠️ [Email Export] Skipped for ${normalizedEmail}: Email reports not enabled.`);
    return { success: false, reason: 'Email reports are disabled for this user' };
  }

  const targetEmail = (settings && settings.reportEmail && settings.reportEmail.trim().length > 0)
    ? settings.reportEmail.trim()
    : normalizedEmail;

  // Fetch user's assigned devices and expand any dual-meter devices (*__M2)
  const user = await User.findOne({ email: normalizedEmail }).lean();
  let baseDeviceIds = (user && user.assignedDevices && user.assignedDevices.length > 0)
    ? user.assignedDevices.map(d => String(d).trim()).filter(Boolean)
    : [];
  if (baseDeviceIds.length === 0 && requestedDeviceId) {
    baseDeviceIds = [String(requestedDeviceId).trim()];
  }
  if (baseDeviceIds.length === 0) {
    baseDeviceIds = ['RICE_MILL_001'];
  }

  let reportDate = reportService.getISTMidnight(date || new Date(Date.now() - 24 * 60 * 60 * 1000));
  const buildExpandedDevices = async (targetIstDate) => {
    const ids = [];
    for (const id of baseDeviceIds) {
      ids.push(id);
      const m2Id = `${id}__M2`;
      const hasM2 = await DailyUsage.exists({ deviceId: m2Id, date: targetIstDate }) || await MeterData.exists({ deviceId: m2Id });
      if (hasM2) ids.push(m2Id);
    }
    return ids;
  };

  let deviceIds = await buildExpandedDevices(reportDate);

  // On manual test-export, if yesterday has neither summary nor logs, fall back to today IST so user gets live data
  if (forceSend) {
    const start = reportService.getISTMidnight(reportDate);
    const end = reportService.getISTEndOfDay(reportDate);
    const hasSummary = await DailyUsage.exists({ deviceId: { $in: deviceIds }, date: start });
    const hasLogs = await MeterData.exists({ deviceId: { $in: deviceIds }, timestamp: { $gte: start, $lte: end } });
    if (!hasSummary && !hasLogs) {
      reportDate = reportService.getISTMidnight(new Date());
      deviceIds = await buildExpandedDevices(reportDate);
    }
  }

  const istStart = reportService.getISTMidnight(reportDate);
  const istEnd = reportService.getISTEndOfDay(reportDate);
  const dateStr = new Date(reportDate).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  console.log(`📊 Generating Collective Multi-Device Excel report with visual graphs for ${normalizedEmail} (${deviceIds.length} devices) on ${dateStr}...`);

  // Gather daily summaries (with live hourly fallback if today / unarchived)
  const deviceSummaries = [];
  for (const id of deviceIds) {
    const summary = await DailyUsage.findOne({ deviceId: id, date: istStart }).lean();
    if (summary) {
      deviceSummaries.push({
        deviceId: id,
        totalKWh: summary.totalKWh || 0,
        totalKVAh: summary.totalKVAh || 0,
        maxKW: summary.maxKW || 0,
        maxKVA: summary.maxKVA || 0,
        avgPF: summary.avgPF || 0
      });
    } else {
      const [hourly, pts] = await Promise.all([
        reportService.computeHourlyDeviceBreakdown(id, istStart),
        MeterData.find({ deviceId: id, timestamp: { $gte: istStart, $lte: istEnd } }).select('KW KVA PF').lean()
      ]);
      const sumKwh = hourly.reduce((s, r) => s + r.kwh, 0);
      const sumKvah = hourly.reduce((s, r) => s + r.kvah, 0);
      const maxKW = pts.length > 0 ? Math.max(...pts.map(p => p.KW || 0)) : 0;
      const maxKVA = pts.length > 0 ? Math.max(...pts.map(p => p.KVA || 0)) : 0;
      const avgPF = pts.length > 0 ? pts.reduce((s, p) => s + (p.PF || 0), 0) / pts.length : 0;
      deviceSummaries.push({ deviceId: id, totalKWh: sumKwh, totalKVAh: sumKvah, maxKW, maxKVA, avgPF });
    }
  }

  // Generate Excel buffer with embedded charts plotted from raw logs
  const excelBuffer = await reportService.generateMultiDeviceExcelData(deviceIds, reportDate);

  // Save reports locally in exports directory & prune files > 7 days old
  const exportDir = path.join(__dirname, '../exports');
  if (!fs.existsSync(exportDir)) {
    fs.mkdirSync(exportDir, { recursive: true });
  }
  try {
    const cutoffMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
    for (const file of fs.readdirSync(exportDir)) {
      const fullPath = path.join(exportDir, file);
      const stat = fs.statSync(fullPath);
      if (stat.isFile() && stat.mtimeMs < cutoffMs) {
        fs.unlinkSync(fullPath);
      }
    }
  } catch (_) {}

  // Safe file writer to avoid EBUSY locks
  const safeWriteFile = (filePath, buffer) => {
    try {
      fs.writeFileSync(filePath, buffer);
    } catch (err) {
      if (err.code === 'EBUSY') {
        const ext = path.extname(filePath);
        const base = path.basename(filePath, ext);
        const dir = path.dirname(filePath);
        const altPath = path.join(dir, `${base}_${Date.now()}${ext}`);
        console.log(`⚠️ File ${path.basename(filePath)} is locked. Saved as: ${path.basename(altPath)}`);
        fs.writeFileSync(altPath, buffer);
      } else {
        throw err;
      }
    }
  };

  const excelPath = path.join(exportDir, `Collective_Meter_Data_${dateStr}.xlsx`);
  safeWriteFile(excelPath, excelBuffer);

  // Prepare HTML Email Body
  const totalKWh = deviceSummaries.reduce((sum, d) => sum + (d.totalKWh || 0), 0);
  const totalKVAh = deviceSummaries.reduce((sum, d) => sum + (d.totalKVAh || 0), 0);
  const peakKW = Math.max(0, ...deviceSummaries.map(d => d.maxKW || 0));
  const validPfs = deviceSummaries.map(d => d.avgPF || 0).filter(pf => pf > 0);
  const plantAvgPF = validPfs.length > 0 ? validPfs.reduce((a, b) => a + b, 0) / validPfs.length : 0;

  let tableRowsHtml = '';
  deviceSummaries.forEach((d) => {
    tableRowsHtml += `
      <tr>
        <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; font-size: 12px; color: #0f172a; font-weight: 500;">${d.deviceId}</td>
        <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; font-size: 12px; color: #334155; text-align: right;">${d.totalKWh.toFixed(1)}</td>
        <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; font-size: 12px; color: #334155; text-align: right;">${d.totalKVAh.toFixed(1)}</td>
        <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; font-size: 12px; color: #334155; text-align: right;">${d.maxKW.toFixed(2)}</td>
        <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; font-size: 12px; color: #334155; text-align: right;">${d.avgPF.toFixed(3)}</td>
      </tr>
    `;
  });

  const htmlEmail = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <title>Rice Mill Daily Energy Report</title>
    </head>
    <body style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; background-color: #f1f5f9; color: #1e293b; margin: 0; padding: 20px;">
      <div style="background-color: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; padding: 30px; max-width: 600px; margin: 0 auto; box-shadow: 0 4px 12px rgba(0,0,0,0.03);">
        
        <div style="background-color: #0f172a; padding: 20px; border-radius: 12px; text-align: center; color: #ffffff; margin-bottom: 25px;">
          <h2 style="margin: 0; font-size: 20px; letter-spacing: 0.5px; font-weight: 700;">DAILY ENERGY REPORT</h2>
          <p style="margin: 5px 0 0 0; color: #94a3b8; font-size: 12px;">Date: ${dateStr} | ${deviceIds.length} Devices</p>
        </div>

        <p style="font-size: 14px; line-height: 1.5; color: #334155;">Hello,</p>
        <p style="font-size: 14px; line-height: 1.5; color: #334155;">
          Here is your automated daily energy report. Below is a high-level summary of energy metrics across all monitoring nodes. The attached Excel spreadsheet contains full visual graphs (24-hour active power load curves, apparent power demand, power factor stability curves), hourly breakdown tables, and complete raw data logs.
        </p>
        
        <h4 style="margin: 20px 0 10px 0; color: #0f172a; font-size: 13px; text-transform: uppercase; letter-spacing: 0.5px;">Collective Plant Totals</h4>
        
        <table style="width: 100%; border-collapse: collapse; margin-bottom: 25px;">
          <tr>
            <td style="width: 50%; padding: 12px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; text-align: center;">
              <div style="font-size: 10px; color: #64748b; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 4px;">Total Energy (Active)</div>
              <div style="font-size: 18px; font-weight: 700; color: #0f172a;">${totalKWh.toFixed(1)} kWh</div>
            </td>
            <td style="width: 50%; padding: 12px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; text-align: center;">
              <div style="font-size: 10px; color: #64748b; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 4px;">Apparent Energy</div>
              <div style="font-size: 18px; font-weight: 700; color: #0f172a;">${totalKVAh.toFixed(1)} kVAh</div>
            </td>
          </tr>
          <tr>
            <td style="width: 50%; padding: 12px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; text-align: center;">
              <div style="font-size: 10px; color: #64748b; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 4px;">Peak Active Power</div>
              <div style="font-size: 18px; font-weight: 700; color: #0f172a;">${peakKW.toFixed(2)} kW</div>
            </td>
            <td style="width: 50%; padding: 12px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; text-align: center;">
              <div style="font-size: 10px; color: #64748b; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 4px;">Avg Power Factor</div>
              <div style="font-size: 18px; font-weight: 700; color: #0f172a;">${plantAvgPF.toFixed(3)}</div>
            </td>
          </tr>
        </table>

        <h4 style="margin: 20px 0 10px 0; color: #0f172a; font-size: 13px; text-transform: uppercase; letter-spacing: 0.5px;">Device Breakdown</h4>
        <table style="width: 100%; border-collapse: collapse; margin-bottom: 25px; border-radius: 8px; overflow: hidden; border: 1px solid #e2e8f0;">
          <thead>
            <tr style="background-color: #1e293b; color: #ffffff;">
              <th style="padding: 10px; font-size: 11px; text-transform: uppercase; text-align: left; font-weight: 600;">Device ID</th>
              <th style="padding: 10px; font-size: 11px; text-transform: uppercase; text-align: right; font-weight: 600;">kWh</th>
              <th style="padding: 10px; font-size: 11px; text-transform: uppercase; text-align: right; font-weight: 600;">kVAh</th>
              <th style="padding: 10px; font-size: 11px; text-transform: uppercase; text-align: right; font-weight: 600;">Peak kW</th>
              <th style="padding: 10px; font-size: 11px; text-transform: uppercase; text-align: right; font-weight: 600;">Avg PF</th>
            </tr>
          </thead>
          <tbody>
            ${tableRowsHtml}
          </tbody>
        </table>

        <p style="font-size: 13px; line-height: 1.5; color: #64748b; margin-bottom: 25px;">
          📊 <b>Visual graphs, hourly breakdown, and raw logs</b> are embedded in the attached Excel spreadsheet (<code>Collective_Meter_Data_${dateStr}.xlsx</code>).
        </p>

        <div style="font-size: 11px; text-align: center; color: #94a3b8; border-top: 1px solid #e2e8f0; padding-top: 15px; margin-top: 25px; line-height: 1.4;">
          This is an automated system notification. Please do not reply directly to this email.<br>
          © 2026 Rice Mill IoT Monitoring Services
        </div>

      </div>
    </body>
    </html>
  `;

  // Send Email with Attachments (Only Excel Workbook with Visual Graphs)
  const emailResult = await sendMail({
    to: targetEmail,
    subject: `📊 Rice Mill Daily Energy Report [${dateStr}]`,
    html: htmlEmail,
    attachments: [
      {
        filename: `Collective_Meter_Data_${dateStr}.xlsx`,
        content: excelBuffer,
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      }
    ]
  });

  if (emailResult.success) {
    return {
      success: true,
      date: dateStr,
      deviceCount: deviceIds.length,
      recipient: targetEmail,
      localExcelPath: excelPath,
      message: `Daily Excel report with embedded graphs for ${deviceIds.length} devices successfully emailed to ${targetEmail}!`
    };
  } else if (emailResult.smtpMissing) {
    return {
      success: false,
      demoMode: true,
      date: dateStr,
      deviceCount: deviceIds.length,
      localExcelPath: excelPath,
      reason: emailResult.reason,
      message: `Report generated locally (server/exports), but email not sent: ${emailResult.reason}`
    };
  } else {
    return {
      success: false,
      date: dateStr,
      deviceCount: deviceIds.length,
      localExcelPath: excelPath,
      reason: emailResult.reason,
      message: `Email sending failed: ${emailResult.reason}`
    };
  }
  } finally {
    isEmailExportRunning = false;
  }
}

module.exports = {
  processDailyEmailExport
};
