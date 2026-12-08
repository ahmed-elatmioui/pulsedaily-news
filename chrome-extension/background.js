chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'EXECUTE_OPTIN') {
    processSiteOptIn(msg.url, msg.email)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ status: 'failed', email: msg.email, url: msg.url, reason: err.message }));
    return true; // Keep message channel open for async response
  }
});

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function processSiteOptIn(rawUrl, email) {
  const targetUrl = rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`;
  let tab = null;

  try {
    // Open site in background tab
    tab = await chrome.tabs.create({ url: targetUrl, active: false });

    // Wait for page load (max 15s)
    await new Promise((resolve) => {
      const timeout = setTimeout(resolve, 15000);
      const listener = (tabId, changeInfo) => {
        if (tabId === tab.id && changeInfo.status === 'complete') {
          chrome.tabs.onUpdated.removeListener(listener);
          clearTimeout(timeout);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(listener);
    });

    await sleep(2000);

    // Step 1: Accept cookies & scroll/trigger newsletter form
    const step1 = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const isVisible = (el) => {
          if (!el) return false;
          const style = window.getComputedStyle(el);
          return style.display !== 'none' && style.visibility !== 'hidden' && el.offsetParent !== null;
        };

        // 1. Accept Cookies
        const cookieWords = ['accept all', 'accept cookies', 'i agree', 'agree', 'allow all', 'accept', 'got it', 'accepter', 'tout accepter'];
        const buttons = Array.from(document.querySelectorAll('button, a, [role="button"]'));
        for (const btn of buttons) {
          const txt = (btn.innerText || btn.textContent || '').trim().toLowerCase();
          if (txt.length > 0 && txt.length < 30 && cookieWords.some(w => txt === w || txt.includes(w))) {
            if (isVisible(btn)) {
              btn.click();
              break;
            }
          }
        }

        // 2. Scroll to trigger lazy footer forms
        window.scrollTo(0, document.body.scrollHeight / 2);
        setTimeout(() => window.scrollTo(0, document.body.scrollHeight), 400);

        // 3. Check if email input exists
        const findEmailInput = () => {
          const inputs = Array.from(document.querySelectorAll('input'));
          return inputs.find(inp => {
            if (!isVisible(inp)) return false;
            const t = (inp.type || '').toLowerCase();
            const n = (inp.name || '').toLowerCase();
            const p = (inp.placeholder || '').toLowerCase();
            const a = (inp.getAttribute('aria-label') || '').toLowerCase();
            return t === 'email' || n.includes('mail') || p.includes('email') || p.includes('e-mail') || a.includes('email');
          });
        };

        if (findEmailInput()) return { foundNow: true };

        // 4. Otherwise click any Newsletter / Subscribe trigger button
        const triggerWords = ['newsletter', 'subscribe', 'sign up', 'join'];
        for (const el of buttons) {
          const txt = (el.innerText || el.textContent || '').trim().toLowerCase();
          if (txt.length > 0 && txt.length < 25 && triggerWords.some(w => txt.includes(w))) {
            if (isVisible(el)) {
              el.click();
              return { clickedTrigger: true };
            }
          }
        }
        return { foundNow: false };
      }
    });

    await sleep(2200);

    // Step 2: Fill Email + Random Realistic Info + Submit Form
    const step2 = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [email],
      func: (userEmail) => {
        const isVisible = (el) => {
          if (!el) return false;
          const style = window.getComputedStyle(el);
          return style.display !== 'none' && style.visibility !== 'hidden' && el.offsetParent !== null;
        };

        const setNativeValue = (el, val) => {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
          if (setter) setter.call(el, val);
          else el.value = val;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };

        const inputs = Array.from(document.querySelectorAll('input'));
        const emailInput = inputs.find(inp => {
          if (!isVisible(inp)) return false;
          const t = (inp.type || '').toLowerCase();
          const n = (inp.name || '').toLowerCase();
          const p = (inp.placeholder || '').toLowerCase();
          const a = (inp.getAttribute('aria-label') || '').toLowerCase();
          return t === 'email' || n.includes('mail') || p.includes('email') || p.includes('e-mail') || a.includes('email');
        });

        if (!emailInput) {
          return { ok: false, reason: 'No visible email field found on page or popups' };
        }

        // Fill email
        emailInput.focus();
        setNativeValue(emailInput, userEmail);

        // Find parent form or closest container
        const container = emailInput.closest('form') || emailInput.parentElement?.parentElement || document.body;

        // Random realistic profile data
        const fnames = ['Adam', 'Liam', 'Noah', 'Lucas', 'Maya', 'Sofia', 'Emma', 'Elena', 'Alex', 'Sarah'];
        const lnames = ['Martin', 'Smith', 'Bernard', 'Johnson', 'Taylor', 'Anderson', 'Miller', 'Wilson'];
        const cities = ['New York', 'London', 'Paris', 'Toronto', 'Chicago', 'Austin'];
        const zips = ['10001', '90210', '75001', '33101', '60601', '78701'];
        const companies = ['Apex Media', 'Nova Digital', 'BluePeak Group', 'Horizon Labs', 'Pulse Ventures'];

        const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
        const fname = pick(fnames);
        const lname = pick(lnames);

        // Fill all extra visible inputs inside container
        const containerInputs = Array.from(container.querySelectorAll('input'));
        for (const inp of containerInputs) {
          if (inp === emailInput || !isVisible(inp)) continue;
          const t = (inp.type || 'text').toLowerCase();
          if (['hidden', 'submit', 'button', 'image', 'file'].includes(t)) continue;

          if (t === 'checkbox') {
            if (!inp.checked) inp.click();
            continue;
          }
          if (t === 'radio') {
            inp.click();
            continue;
          }
          if (inp.value && inp.value.trim() !== '') continue;

          const hint = `${inp.name || ''} ${inp.placeholder || ''} ${inp.getAttribute('aria-label') || ''}`.toLowerCase();
          if (hint.includes('first') || hint.includes('fname') || hint.includes('prenom')) {
            setNativeValue(inp, fname);
          } else if (hint.includes('last') || hint.includes('lname') || hint.includes('nom')) {
            setNativeValue(inp, lname);
          } else if (hint.includes('name')) {
            setNativeValue(inp, `${fname} ${lname}`);
          } else if (hint.includes('phone') || hint.includes('tel')) {
            setNativeValue(inp, `+1202555${Math.floor(1000 + Math.random() * 9000)}`);
          } else if (hint.includes('zip') || hint.includes('postal')) {
            setNativeValue(inp, pick(zips));
          } else if (hint.includes('city')) {
            setNativeValue(inp, pick(cities));
          } else if (hint.includes('company') || hint.includes('org')) {
            setNativeValue(inp, pick(companies));
          } else {
            setNativeValue(inp, fname);
          }
        }

        // Fill <select> dropdowns randomly
        const selects = Array.from(container.querySelectorAll('select'));
        for (const sel of selects) {
          if (isVisible(sel) && sel.options.length > 1) {
            sel.selectedIndex = 1;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }

        // Find and click Submit button
        const submitWords = ['subscribe', 'sign up', 'signup', 'join', 'submit', 'get started', 'send', 'register'];
        const submitCandidates = Array.from(container.querySelectorAll('button, input[type="submit"], [role="button"]'));
        let submitBtn = submitCandidates.find(b => isVisible(b) && b.type === 'submit');
        if (!submitBtn) {
          submitBtn = submitCandidates.find(b => {
            if (!isVisible(b)) return false;
            const txt = (b.innerText || b.value || '').trim().toLowerCase();
            return submitWords.some(w => txt.includes(w));
          });
        }

        if (submitBtn) {
          submitBtn.click();
        } else {
          const form = emailInput.closest('form');
          if (form) form.requestSubmit ? form.requestSubmit() : form.submit();
          else emailInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
        }

        return { ok: true };
      }
    });

    const fillResult = step2?.[0]?.result;
    if (!fillResult || !fillResult.ok) {
      await chrome.tabs.remove(tab.id);
      return { status: 'failed', email, url: targetUrl, reason: fillResult?.reason || 'Could not locate form' };
    }

    // Step 3: Wait 4 seconds for submission response and check confirmation text
    await sleep(4000);
    const step3 = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const text = (document.body.innerText || '').toLowerCase();
        const successWords = [
          'thank you', 'thanks for subscribing', "you're subscribed", 'you are subscribed',
          'almost finished', 'confirm your email', 'check your inbox', 'check your email',
          'welcome to', 'successfully subscribed', 'subscription confirmed', 'thankyou'
        ];
        const confirmed = successWords.some(w => text.includes(w));
        return { confirmed, finalUrl: window.location.href };
      }
    });

    const check = step3?.[0]?.result || {};
    await chrome.tabs.remove(tab.id);

    return {
      status: 'success',
      email,
      url: check.finalUrl || targetUrl,
      esp: check.confirmed ? 'Chrome Confirmed ✓' : 'Chrome Submitted'
    };
  } catch (err) {
    if (tab?.id) {
      try { await chrome.tabs.remove(tab.id); } catch (_) {}
    }
    return { status: 'failed', email, url: targetUrl, reason: err.message?.slice(0, 70) || 'Browser error' };
  }
}
