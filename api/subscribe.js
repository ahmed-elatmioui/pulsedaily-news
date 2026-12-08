export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { email, url, esp, geminiKey } = req.body;

  if (!email || !url || !geminiKey) {
    return res.status(400).json({ status: 'failed', reason: 'Missing email, URL, or Gemini API key' });
  }

  const targetUrl = url.startsWith('http') ? url : `https://${url}`;
  const geminiEndpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiKey}`;

  try {
    // 1. Fetch target webpage
    const pageRes = await fetch(targetUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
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

    // 2. Ask Gemini AI to extract the exact newsletter form endpoint, method, and payload fields
    const prompt = `You are an automated form parser. Inspect the HTML of ${targetUrl}.
1. Check if the site uses or is compatible with "${esp}" (if clearly using a completely different ESP, set "espMatch": false, otherwise true).
2. Find the newsletter subscription <form> or signup endpoint.
3. Extract the exact submission URL ("actionUrl", resolved relative to ${targetUrl}), HTTP method ("POST" or "GET"), the email input field name ("emailField", e.g., "EMAIL" or "email"), and any required hidden fields ("hiddenFields" object).
If no static form endpoint exists (e.g., pure JS popup or protected), set "found": false.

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

    const aiRes = await fetch(geminiEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: "application/json" }
      })
    });

    const aiData = await aiRes.json();
    if (!aiRes.ok) {
      return res.status(200).json({
        status: 'failed',
        email,
        url: targetUrl,
        reason: `Gemini Error: ${aiData.error?.message || 'API failed'}`
      });
    }

    const formInfo = JSON.parse(aiData.candidates?.[0]?.content?.parts?.[0]?.text || '{}');

    if (!formInfo.found || !formInfo.actionUrl) {
      return res.status(200).json({
        status: 'failed',
        email,
        url: targetUrl,
        reason: 'No static newsletter form detected (JS-rendered or protected)'
      });
    }

    if (esp !== 'any' && formInfo.espMatch === false) {
      return res.status(200).json({
        status: 'failed',
        email,
        url: targetUrl,
        reason: `ESP mismatch (Detected: ${formInfo.detectedEsp || 'Other'})`
      });
    }

    // 3. Build payload and submit subscription request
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
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0',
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
        esp: formInfo.detectedEsp || esp
      });
    } else {
      return res.status(200).json({
        status: 'failed',
        email,
        url: targetUrl,
        reason: `Form rejected with HTTP ${subRes.status}`
      });
    }
  } catch (err) {
    return res.status(200).json({
      status: 'failed',
      email,
      url: targetUrl,
      reason: err.message?.slice(0, 60) || 'Request timeout'
    });
  }
}
