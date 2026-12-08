const GEMINI_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-3-flash',
  'gemini-2.5-flash-lite'
];

async function callGeminiWithFallback(geminiKey, prompt, isJson = true) {
  let lastError = 'All Gemini models failed';

  for (const model of GEMINI_MODELS) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`;
    try {
      const body = {
        contents: [{ parts: [{ text: prompt }] }],
        ...(isJson ? { generationConfig: { responseMimeType: 'application/json' } } : {})
      };

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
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

  const { mode, urls, esp, geminiKey } = req.body;

  if (!geminiKey) {
    return res.status(400).json({ error: 'Gemini API Key is required' });
  }

  try {
    if (mode === 'discover') {
      const espFilter = esp === 'any'
        ? 'popular independent tech, finance, marketing, and lifestyle newsletters (using Mailchimp, Beehiiv, Substack, ConvertKit, Brevo, SendGrid, or Klaviyo)'
        : `websites, independent blogs, or newsletters that use "${esp}" for their email signup forms`;

      const prompt = `Give me 10 real, active direct newsletter signup page URLs (like https://domain.com/newsletter or https://domain.com/subscribe) from ${espFilter}.
IMPORTANT:
- Avoid major paywalled/Cloudflare-heavy news sites (do NOT return axios.com, vox.com, theverge.com, nytimes.com, wsj.com).
- Prefer direct newsletter landing pages, indie tech digests, SaaS blogs, and embedded signup pages that have an HTML email input form directly on the page.
Return ONLY a valid JSON array of HTTPS URLs. No markdown, no explanation.`;

      const { text, usedModel } = await callGeminiWithFallback(geminiKey, prompt, true);
      const discoveredUrls = JSON.parse(text);
      return res.status(200).json({ urls: discoveredUrls, model: usedModel });
    }

    if (mode === 'scan') {
      const results = [];
      let activeModel = '';

      for (const rawUrl of (urls || [])) {
        const url = rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`;
        try {
          const siteRes = await fetch(url, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
              'Accept': 'text/html,application/xhtml+xml'
            },
            signal: AbortSignal.timeout(8000)
          });
          const html = await siteRes.text();
          const formsMatch = html.match(/<form[\s\S]*?<\/form>/gi) || [];
          const relevantHtml = (formsMatch.join('\n') + '\n' + html.slice(-15000)).slice(0, 22000);

          const prompt = `Analyze this HTML from ${url}. Identify which Email Service Provider (ESP) or newsletter system it uses (e.g., Mailchimp, SparkPost, SendGrid, Brevo, Klaviyo, ConvertKit, Substack, Beehiiv, HubSpot, ActiveCampaign, MailerLite, Amazon SES, or Local/Custom SMTP), and find the newsletter subscription form action URL if present.
Return ONLY valid JSON: {"esp": "Name", "endpoint": "/form-action-or-none", "ready": true}

HTML:
${relevantHtml}`;

          const { text, usedModel } = await callGeminiWithFallback(geminiKey, prompt, true);
          activeModel = usedModel;
          const parsed = JSON.parse(text || '{}');

          results.push({
            url,
            esp: parsed.esp || 'Unknown',
            endpoint: parsed.endpoint || '/newsletter',
            ready: Boolean(parsed.ready)
          });
        } catch (err) {
          results.push({
            url,
            esp: 'Blocked / Timeout',
            endpoint: '-',
            ready: false
          });
        }
      }

      return res.status(200).json({ results, model: activeModel });
    }

    return res.status(400).json({ error: 'Invalid mode' });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
}
