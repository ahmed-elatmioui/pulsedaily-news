export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const { mode, esp, urls, geminiKey, count } = req.body;
  if (!geminiKey) {
    return res.status(400).json({ error: 'Missing Gemini API Key' });
  }

  const targetCount = Math.min(Math.max(parseInt(count, 10) || 10, 1), 100);
  const models = ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-2.5-flash'];

  async function askGemini(promptText) {
    let lastError = 'No Gemini models responded';
    for (const model of models) {
      try {
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(geminiKey)}`;
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: promptText }] }],
            generationConfig: { temperature: 0.25 }
          })
        });
        const data = await response.json();
        if (!response.ok) {
          lastError = data?.error?.message || `HTTP ${response.status}`;
          continue;
        }
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        if (text) return { text, model };
      } catch (err) {
        lastError = err.message;
      }
    }
    throw new Error(lastError);
  }

  // MODE 1: Discover real newsletter signup URLs by ESP and exact requested count (1 - 100)
  if (mode === 'discover') {
    const espFilter = esp && esp !== 'any'
      ? `that specifically send their newsletters using ${esp}`
      : 'across popular email service providers (Mailchimp, Klaviyo, Brevo, ConvertKit, Beehiiv, SendGrid, SparkPost)';

    const prompt = `Provide a list of EXACTLY ${targetCount} real, active, well-known English-language blogs, tech publications, e-commerce brands, or independent newsletters ${espFilter} that have a public email newsletter signup form on their homepage or newsletter page.
Rules:
- Return ONLY the full https:// URLs, one per line.
- Provide up to ${targetCount} unique, real domains.
- No numbering, no bullet points, no markdown, no explanations.`;

    try {
      const { text, model } = await askGemini(prompt);
      const foundUrls = [...new Set(
        text
          .split('\n')
          .map(line => line.trim().replace(/^[-*•\d.)\s]+/, ''))
          .filter(line => line.startsWith('http://') || line.startsWith('https://'))
      )].slice(0, targetCount);

      return res.status(200).json({ urls: foundUrls, model, requested: targetCount });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // MODE 2: DNS SPF + HTML ESP Audit
  if (mode === 'scan') {
    const targetUrls = Array.isArray(urls) ? urls.slice(0, 50) : [];
    const results = [];

    for (const rawUrl of targetUrls) {
      const cleanUrl = rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`;
      let hostname = '';
      try {
        hostname = new URL(cleanUrl).hostname;
      } catch (_) {
        results.push({ url: cleanUrl, esp: 'Invalid URL', endpoint: '-', ready: false });
        continue;
      }

      let spfRecords = '';
      try {
        const dnsRes = await fetch(`https://dns.google/resolve?name=${encodeURIComponent(hostname)}&type=TXT`);
        const dnsJson = await dnsRes.json();
        spfRecords = (dnsJson.Answer || []).map(a => a.data).join(' | ');
      } catch (_) {}

      let htmlSnippet = '';
      let hasEmailForm = false;
      try {
        const pageRes = await fetch(cleanUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36' },
          signal: AbortSignal.timeout(7000)
        });
        const html = await pageRes.text();
        hasEmailForm = /type=["']email["']|newsletter|subscribe/i.test(html);
        htmlSnippet = html.slice(0, 12000);
      } catch (_) {}

      let detectedEsp = 'Unknown';
      let endpoint = hostname;

      if (/sparkpostmail\.com/i.test(spfRecords)) { detectedEsp = 'SparkPost'; endpoint = 'spf.sparkpostmail.com'; }
      else if (/sendgrid\.net/i.test(spfRecords)) { detectedEsp = 'SendGrid'; endpoint = 'sendgrid.net'; }
      else if (/mcsv\.net|list-manage\.com/i.test(spfRecords + htmlSnippet)) { detectedEsp = 'Mailchimp'; endpoint = 'list-manage.com'; }
      else if (/amazonses\.com/i.test(spfRecords)) { detectedEsp = 'Amazon SES'; endpoint = 'amazonses.com'; }
      else if (/sendinblue\.com|brevo\.com/i.test(spfRecords + htmlSnippet)) { detectedEsp = 'Brevo'; endpoint = 'brevo.com'; }
      else if (/klaviyo/i.test(spfRecords + htmlSnippet)) { detectedEsp = 'Klaviyo'; endpoint = 'klaviyo.com'; }
      else if (/mailgun\.org/i.test(spfRecords)) { detectedEsp = 'Mailgun'; endpoint = 'mailgun.org'; }
      else if (/hubspotemail\.net|hsforms/i.test(spfRecords + htmlSnippet)) { detectedEsp = 'HubSpot'; endpoint = 'hsforms.com'; }
      else if (/activehosted\.com/i.test(spfRecords + htmlSnippet)) { detectedEsp = 'ActiveCampaign'; endpoint = 'activehosted.com'; }
      else {
        try {
          const { text } = await askGemini(`Identify the Email Service Provider (ESP) for domain ${hostname}. SPF TXT: "${spfRecords.slice(0, 500)}". Reply with ONLY the ESP name (e.g., Mailchimp, SparkPost, SendGrid, Klaviyo, Brevo, Amazon SES, or Local SMTP).`);
          detectedEsp = text.trim().split('\n')[0].slice(0, 30) || 'Local SMTP';
        } catch (_) {
          detectedEsp = 'Local SMTP';
        }
      }

      results.push({
        url: cleanUrl,
        esp: detectedEsp,
        endpoint,
        ready: hasEmailForm
      });
    }

    return res.status(200).json({ results });
  }

  return res.status(400).json({ error: 'Invalid mode' });
}
