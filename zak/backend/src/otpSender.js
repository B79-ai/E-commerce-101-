// Sends the 6-digit sign-up code. Plug in your SMS provider by pointing SMS_WEBHOOK_URL at a
// small endpoint that receives { phone, message } and forwards it (e.g. via your SMS gateway).
export function makeOtpSender(config) {
  return async ({ phone, code }) => {
    const message = `Your verification code is ${code}. It expires in 10 minutes.`;
    if (config.smsWebhookUrl) {
      const res = await fetch(config.smsWebhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, message }),
      });
      if (!res.ok) throw new Error(`SMS webhook failed with ${res.status}`);
      return;
    }
    if (config.production) throw new Error('SMS_WEBHOOK_URL is required in production');
    console.log(`[dev] OTP for ${phone}: ${code}`); // development only
  };
}
