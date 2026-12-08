const GEMINI_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-3-flash',
  'gemini-2.5-flash-lite'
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
        return {
          text: data.candidates[0].content.parts[0].text,
          usedModel: model
        };
      }

      lastError = data.error?.message || `HTTP ${res.status} on ${model}`;
      if (res.status === 400 && lastError.toLowerCase().includes('api key')) {
        throw new Error(lastError);
      }
    } catch (err) {
      lastError = err.message;
      if (lastError.toLowerCase().includes('api key')) throw err;
    }
  }

  throw new Error(lastError);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { email, url, esp, geminiKey } = req.body;

  if (!email || !url || !geminiKey) {
    return res.status(400).json({ status: 'failed', reason: 'Missing email, URL, or Gemini API key' });
  }

  const targetUrl = url.startsWith('http') ? url : `https://${url}`;

  try {
    const pageRes = await fetch(targetUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml'
      },
      signal: AbortSignal.timeout(9000)
    });

    if (!pageRes.ok) {
      return res.status(200).json({
        status: 'failed',
        email,
        url: targetUrl,
        reason: `Site returned HTTP ${pageRes.status}`
      });
    }

    const html = await pageRes.text();
    const htmlChunk = html.slice(0, 22000);

    const prompt = `You are an automated form parser. Inspect the HTML of ${targetUrl}.
1. Check if the site uses or is compatible with "${esp}" (if clearly using a completely different ESP, set "espMatch": false, otherwise true).
2. Find the newsletter subscription <form> or signup endpoint.
3. Extract the exact submission URL ("actionUrl", resolved relative to ${targetUrl}), HTTP method ("POST" or "GET"), the email input field name ("emailField", e.g., "EMAIL" or "email"), and any required hidden fields ("hiddenFields" object).
If no static form endpoint exists, set "found": false.

Return ONLY valid JSON:
{
  "found": true,
  "espMatch": true,
  "detectedEsp": "string",
  "actionUrl": "https://...",
  "method": "POST",
  "emailField": "EMAIL",
  "hiddenFields": {}
}

HTML:
${htmlChunk}`;

    const { text, usedModel } = await callGeminiWithFallback(geminiKey, prompt);
    const formInfo = JSON.parse(text || '{}');

    if (!formInfo.found || !formInfo.actionUrl) {
      return res.status(200).json({
        status: 'failed',
        email,
        url: targetUrl,
        model: usedModel,
        reason: 'No static newsletter form detected (JS-rendered or protected)'
      });
    }

    if (esp !== 'any' && formInfo.espMatch === false) {
      return res.status(200).json({
        status: 'failed',
        email,
        url: targetUrl,
        model: usedModel,
        reason: `ESP mismatch (Detected: ${formInfo.detectedEsp || 'Other'})`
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
    const method = (formInfo.method || 'POST').toUpperCase();
    const fetchOpts = {
      method,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0',
        'Referer': targetUrl,
        'Origin': new URL(targetUrl).origin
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

    if (subRes.ok || subRes.status === 302 || subRes.status === 201) {
      return res.status(200).json({
        status: 'success',
        email,
        url: targetUrl,
        esp: formInfo.detectedEsp || esp,
        model: usedModel
      });
    } else {
      return res.status(200).json({
        status: 'failed',
        email,
        url: targetUrl,
        model: usedModel,
        reason: `Form rejected with HTTP ${subRes.status}`
      });
    }
  } catch (err) {
    return res.status(200).json({
      status: 'failed',
      email,
      url: targetUrl,
      reason: err.message?.slice(0, 80) || 'Request failed'
    });
  }
}
