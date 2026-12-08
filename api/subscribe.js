const GEMINI_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-3-flash'
];

async function callGeminiWithFallback(geminiKey, prompt) {
  let lastError = 'All Gemini models failed';

  for (const model of GEMINI_MODELS) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json' }
        }),
        signal: AbortSignal.timeout(12000)
      });

      const data = await res.json();
      if (res.ok && data.candidates?.[0]?.content?.parts?.[0]?.text) {
        return { text: data.candidates[0].content.parts[0].text, usedModel: model };
      }
      lastError = data.error?.message || `HTTP ${res.status} on ${model}`;
      if (res.status === 400 && lastError.toLowerCase().includes('api key')) throw new Error(lastError);
    } catch (err) {
      lastError = err.message;
      if (lastError.toLowerCase().includes('api key')) throw err;
    }
  }
  throw new Error(lastError);
}

async function fetchHtmlSmart(url) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
  };

  const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
  if (!res.ok) return { ok: false, status: res.status, html: '', finalUrl: url, cookies: '' };

  let html = await res.text();
  let finalUrl = res.url || url;
  let cookies = res.headers.get('set-cookie') || '';

  const hasEmailInput = /type=["']email["']|name=["'][^"']*mail/i.test(html);
  if (!hasEmailInput) {
    const base = new URL(finalUrl).origin;
    for (const path of ['/newsletter', '/newsletters', '/subscribe']) {
      if (finalUrl.endsWith(path)) continue;
      try {
        const subPage = await fetch(base + path, { headers, signal: AbortSignal.timeout(5000) });
        if (subPage.ok) {
          const subHtml = await subPage.text();
          if (/type=["']email["']|name=["'][^"']*mail/i.test(subHtml)) {
            html = subHtml;
            finalUrl = subPage.url || (base + path);
            cookies = subPage.headers.get('set-cookie') || cookies;
            break;
          }
        }
      } catch (_) {}
    }
  }

  return { ok: true, status: 200, html, finalUrl, cookies };
}

function extractFormContext(html) {
  const forms = html.match(/<form[\s\S]*?<\/form>/gi) || [];
  const scripts = (html.match(/<script[^>]*src=["'][^"']+["'][^>]*>/gi) || []).join('\n');
  const footer = html.slice(-14000);
  return `SCRIPTS:\n${scripts}\n\nFORMS:\n${forms.join('\n---\n')}\n\nFOOTER:\n${footer}`.slice(0, 26000);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { email, url, esp, geminiKey } = req.body;
  if (!email || !url || !geminiKey) {
    return res.status(400).json({ status: 'failed', reason: 'Missing email, URL, or Gemini API key' });
  }

  const targetUrl = url.startsWith('http') ? url : `https://${url}`;

  try {
    const page = await fetchHtmlSmart(targetUrl);
    if (!page.ok) {
      return res.status(200).json({ status: 'failed', email, url: targetUrl, reason: `HTTP ${page.status}` });
    }

    const extractedContext = extractFormContext(page.html);

    const prompt = `You are an automated newsletter form parser. Inspect the HTML of ${page.finalUrl}.
Find the newsletter subscription <form> or signup endpoint.
Extract:
- "found": true if a real HTML <form> with an email input is present.
- "detectedEsp": detected ESP name (Mailchimp, ConvertKit, Substack, Beehiiv, Brevo, Klaviyo, SendGrid, HubSpot, ActiveCampaign, MailerLite, or Custom).
- "actionUrl": exact submission URL (resolved against ${page.finalUrl}).
- "method": "POST" or "GET" (default "POST").
- "emailField": exact name attribute of the email input (e.g., "EMAIL", "email").
- "hiddenFields": object of all hidden input names and their default values.

Return ONLY valid JSON:
{
  "found": true,
  "detectedEsp": "Mailchimp",
  "actionUrl": "https://...",
  "method": "POST",
  "emailField": "EMAIL",
  "hiddenFields": {}
}

EXTRACTED HTML:
${extractedContext}`;

    const { text, usedModel } = await callGeminiWithFallback(geminiKey, prompt);
    const formInfo = JSON.parse(text || '{}');

    if (!formInfo.found || !formInfo.actionUrl) {
      return res.status(200).json({
        status: 'failed',
        email,
        url: page.finalUrl,
        model: usedModel,
        reason: 'No static HTML form (requires headless browser)'
      });
    }

    const formData = new URLSearchParams();
    if (formInfo.hiddenFields && typeof formInfo.hiddenFields === 'object') {
      for (const [k, v] of Object.entries(formInfo.hiddenFields)) {
        formData.append(k, String(v ?? ''));
      }
    }
    formData.append(formInfo.emailField || 'email', email);

    let submitUrl = formInfo.actionUrl;
    let method = (formInfo.method || 'POST').toUpperCase();

    // Special Direct Mailchimp POST-JSON endpoint (bypasses browser JS requirement!)
    if (submitUrl.includes('list-manage.com/subscribe/post')) {
      submitUrl = submitUrl.replace('/subscribe/post', '/subscribe/post-json');
      formData.append('c', 'jQueryCallback');
      method = 'GET';
    }

    const fetchOpts = {
      method,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36',
        'Referer': page.finalUrl,
        'Origin': new URL(page.finalUrl).origin,
        ...(page.cookies ? { 'Cookie': page.cookies } : {})
      },
      signal: AbortSignal.timeout(9000)
    };

    if (method === 'GET') {
      const u = new URL(submitUrl);
      formData.forEach((v, k) => u.searchParams.append(k, v));
      submitUrl = u.toString();
    } else {
      fetchOpts.headers['Content-Type'] = 'application/x-www-form-urlencoded';
      fetchOpts.body = formData.toString();
    }

    const subRes = await fetch(submitUrl, fetchOpts);
    const responseBody = await subRes.text();
    const lowerBody = responseBody.toLowerCase();

    // Verify Mailchimp JSONP explicit response
    if (submitUrl.includes('post-json')) {
      if (lowerBody.includes('"result":"success"') || lowerBody.includes('already subscribed')) {
        return res.status(200).json({
          status: 'success',
          email,
          url: page.finalUrl,
          esp: 'Mailchimp (Verified)',
          model: usedModel
        });
      } else {
        const msgMatch = responseBody.match(/"msg":"([^"]+)"/);
        return res.status(200).json({
          status: 'failed',
          email,
          url: page.finalUrl,
          model: usedModel,
          reason: msgMatch ? msgMatch[1].replace(/<[^>]*>/g, '').slice(0, 70) : 'Mailchimp rejected'
        });
      }
    }

    // Strict verification for standard forms: check for confirmation keywords or redirect
    const successKeywords = ['thank you', 'thanks for subscribing', 'almost finished', 'confirm your email', 'check your inbox', 'successfully subscribed', 'welcome'];
    const errorKeywords = ['captcha', 'recaptcha', 'forbidden', 'invalid', 'error', 'required', 'blocked'];

    const hasError = errorKeywords.some(w => lowerBody.includes(w)) && !successKeywords.some(w => lowerBody.includes(w));
    const isConfirmed = subRes.status === 302 || successKeywords.some(w => lowerBody.includes(w));

    if ((subRes.ok || subRes.status === 302) && !hasError && isConfirmed) {
      return res.status(200).json({
        status: 'success',
        email,
        url: page.finalUrl,
        esp: formInfo.detectedEsp || esp,
        model: usedModel
      });
    } else {
      return res.status(200).json({
        status: 'failed',
        email,
        url: page.finalUrl,
        model: usedModel,
        reason: hasError ? 'Blocked by Captcha / Validation' : 'Requires real browser JS execution'
      });
    }
  } catch (err) {
    return res.status(200).json({
      status: 'failed',
      email,
      url: targetUrl,
      reason: err.message?.slice(0, 70) || 'Timeout'
    });
  }
}
