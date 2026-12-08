export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { mode, urls, esp, geminiKey } = req.body;

  if (!geminiKey) {
    return res.status(400).json({ error: 'Gemini API Key is required' });
  }

  const geminiEndpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiKey}`;

  try {
    // MODE 1: Ask Gemini to find real websites using a specific ESP
    if (mode === 'discover') {
      const prompt = `List 8 real, popular websites, blogs, or tech newsletters that are well-known to use "${esp}" for their email newsletters. Return ONLY a valid JSON array of HTTPS URLs (e.g. ["https://example.com", "https://example2.com"]). Do not include markdown or extra text.`;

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
        return res.status(aiRes.status).json({ error: aiData.error?.message || 'Gemini API error' });
      }

      const text = aiData.candidates?.[0]?.content?.parts?.[0]?.text || '[]';
      const discoveredUrls = JSON.parse(text);
      return res.status(200).json({ urls: discoveredUrls });
    }

    // MODE 2: Scan given URLs using HTML fetch + Gemini analysis
    if (mode === 'scan') {
      const results = [];

      for (let rawUrl of (urls || [])) {
        const url = rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`;
        try {
          const siteRes = await fetch(url, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0.0.0' },
            signal: AbortSignal.timeout(8000)
          });
          const html = await siteRes.text();
          const snippet = html.slice(0, 18000); // Send first 18KB of HTML to Gemini

          const prompt = `Analyze this HTML snippet from ${url}. Identify which Email Service Provider (ESP) or newsletter system it uses (e.g., Mailchimp, SparkPost, SendGrid, Brevo, Klaviyo, ConvertKit, Substack, Beehiiv, HubSpot, ActiveCampaign, MailerLite, Amazon SES, or Custom/Local SMTP), and find the newsletter subscription form action URL if present.
Return ONLY valid JSON: {"esp": "Name", "endpoint": "/form-action-or-none", "ready": true_or_false}

HTML:
${snippet}`;

          const aiRes = await fetch(geminiEndpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { responseMimeType: "application/json" }
            })
          });

          const aiData = await aiRes.json();
          const parsed = JSON.parse(aiData.candidates?.[0]?.content?.parts?.[0]?.text || '{}');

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

      return res.status(200).json({ results });
    }

    return res.status(400).json({ error: 'Invalid mode' });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
}
