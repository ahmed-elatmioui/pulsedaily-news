const GEMINI_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-3-flash'
];

const SPF_PATTERNS = {
  'SparkPost': ['sparkpostmail.com', 'spmailtechno.com', 'sparkpost'],
  'SendGrid': ['sendgrid.net', 'sendgrid.com'],
  'Mailchimp': ['mcsv.net', 'mailchimp.com', 'mandrillapp.com'],
  'Amazon SES': ['amazonses.com'],
  'Brevo': ['sendinblue.com', 'brevo.com', 'spf.brevo.com'],
  'Klaviyo': ['klaviyo.com', 'klaviyomail.com'],
  'Mailgun': ['mailgun.org'],
  'Postmark': ['postmarkapp.com', 'mtasv.net'],
  'HubSpot': ['hubspotemail.net', 'hubspot.com'],
  'ActiveCampaign': ['activehosted.com', 'emsd1.com'],
  'ConvertKit': ['convertkit.com', 'ck.page'],
  'Constant Contact': ['constantcontact.com', 'ccsend.com'],
  'Salesforce': ['exacttarget.com', 'salesforce.com'],
  'Marketo': ['mktomail.com', 'marketo.com']
};

async function detectEspViaDns(domain) {
  try {
    const cleanDomain = domain.replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
    const dnsRes = await fetch(`https://dns.google/resolve?name=${encodeURIComponent(cleanDomain)}&type=TXT`, {
      signal: AbortSignal.timeout(4000)
    });
    const dnsData = await dnsRes.json();
    const txtRecords = (dnsData.Answer || []).map(a => a.data.toLowerCase()).join(' ');

    const detected = [];
    for (const [espName, patterns] of Object.entries(SPF_PATTERNS)) {
      if (patterns.some(p => txtRecords.includes(p))) {
        detected.push(espName);
      }
    }
    return detected;
  } catch (_) {
    return [];
  }
}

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

async function verifyUrlHasEmailForm(url) {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36',
        'Accept': 'text/html'
      },
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) return null;
    const html = await res.text();
    if (/type=["']email["']|name=["'][^"']*mail/i.test(html)) {
      return res.url || url;
    }
    return null;
  } catch (_) {
    return null;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { mode, urls, esp, geminiKey } = req.body;
  if (!geminiKey) return res.status(400).json({ error: 'Gemini API Key is required' });

  try {
    if (mode === 'discover') {
      const prompt = `Give me 15 real, active website URLs or newsletter signup pages (e.g. blogs, tech newsletters, SaaS sites, independent publications) that use "${esp}" for email newsletters.
CRITICAL:
- Provide real, working root domains or verified newsletter URLs (do NOT invent fake subpaths).
- Prefer sites with visible HTML newsletter signup forms (Mailchimp, ConvertKit, Substack, Beehiiv, Brevo, WordPress newsletter widgets, etc.).
Return ONLY a valid JSON array of HTTPS URLs.`;

      const { text, usedModel } = await callGeminiWithFallback(geminiKey, prompt, true);
      const candidates = JSON.parse(text || '[]');

      const verified = await Promise.all(candidates.map(async (u) => {
        const validUrl = await verifyUrlHasEmailForm(u);
        if (!validUrl) return null;
        if (esp && esp !== 'any') {
          const dnsEsps = await detectEspViaDns(validUrl);
          if (dnsEsps.length && !dnsEsps.some(d => d.toLowerCase().includes(esp.toLowerCase()))) {
            return validUrl; // Keep if form exists, full check happens on submit
          }
        }
        return validUrl;
      }));

      const validUrls = [...new Set(verified.filter(Boolean))];
      return res.status(200).json({
        urls: validUrls.length ? validUrls : candidates.slice(0, 6),
        model: usedModel
      });
    }

    if (mode === 'scan') {
      const results = [];
      let activeModel = '';

      for (const rawUrl of (urls || [])) {
        const url = rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`;
        const dnsEsps = await detectEspViaDns(url);

        try {
          const siteRes = await fetch(url, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36',
              'Accept': 'text/html'
            },
            signal: AbortSignal.timeout(7000)
          });
          const html = await siteRes.text();
          const hasForm = /type=["']email["']|name=["'][^"']*mail/i.test(html);
          const formsMatch = html.match(/<form[\s\S]*?<\/form>/gi) || [];
          const relevantHtml = (formsMatch.join('\n') + '\n' + html.slice(-12000)).slice(0, 20000);

          const prompt = `Analyze this HTML from ${url}. DNS SPF already detected: [${dnsEsps.join(', ') || 'None'}].
Identify the exact Email Service Provider (ESP) used for newsletters and the form action URL.
Return ONLY valid JSON: {"esp": "Name", "endpoint": "/form-action", "ready": ${hasForm}}

HTML:
${relevantHtml}`;

          const { text, usedModel } = await callGeminiWithFallback(geminiKey, prompt, true);
          activeModel = usedModel;
          const parsed = JSON.parse(text || '{}');

          const finalEsp = dnsEsps.length ? `${dnsEsps.join(' + ')} (DNS Verified)` : (parsed.esp || 'Unknown');

          results.push({
            url,
            esp: finalEsp,
            endpoint: parsed.endpoint || '/newsletter',
            ready: hasForm
          });
        } catch (err) {
          results.push({
            url,
            esp: dnsEsps.length ? `${dnsEsps.join(' + ')} (DNS Only)` : 'Blocked / Timeout',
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
