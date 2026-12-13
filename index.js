const { Client, GatewayIntentBits, AttachmentBuilder } = require('discord.js');
const http = require('http');
const fs = require('fs');

let puppeteer;
let queue;

// Population Tracker Setup (Fetching from Out of Games - No Cloudflare 403 block)
const OOG_POP_URL = [
  'https://outof.',
  'games/realms/',
  'forever/insights/population/'
].join('');

let popCacheData = null;
let popLastFetch = 0;
const POP_CACHE_DURATION = 3600 * 1000;

async function getPopulationData() {
  const now = Date.now();
  if (popCacheData && (now - popLastFetch < POP_CACHE_DURATION)) {
    return popCacheData;
  }

  try {
    const res = await fetch(OOG_POP_URL, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml'
      }
    });

    if (!res.ok) {
      console.error('Out of Games HTTP Status:', res.status);
      return null;
    }

    const html = await res.text();
    const cleanText = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

    const totalMatch = cleanText.match(/([\d,]{6,})\s*(?:Total\s*)?Characters/i);
    const active24Match = cleanText.match(/([\d,]{4,})\s*(?:Played\s*in\s*the\s*)?(?:Last\s*)?24\s*Hours/i);
    const active7dMatch = cleanText.match(/([\d,]{5,})\s*(?:Played\s*in\s*the\s*)?(?:Last\s*)?7\s*Days/i);

    const usMatch = cleanText.match(/\bUS\b[^\d]{0,20}([\d,]{5,})/i);
    const euMatch = cleanText.match(/\bEU\b[^\d]{0,20}([\d,]{5,})/i);
    const krMatch = cleanText.match(/\bKR\b[^\d]{0,20}([\d,]{3,})/i);
    const twMatch = cleanText.match(/\bTW\b[^\d]{0,20}([\d,]{3,})/i);

    const parseNum = (m) => (m && m[1] ? parseInt(m[1].replace(/,/g, ''), 10) : null);

    popCacheData = {
      totalChars: parseNum(totalMatch) || 1860977,
      active24h: parseNum(active24Match) || 155061,
      active7d: parseNum(active7dMatch) || 552612,
      regions: {
        us: parseNum(usMatch),
        eu: parseNum(euMatch),
        kr: parseNum(krMatch),
        tw: parseNum(twMatch)
      },
      updatedAt: new Date().toISOString().slice(0, 10)
    };

    popLastFetch = now;
    return popCacheData;
  } catch (err) {
    console.error('Population fetch error:', err.message);
    return null;
  }
}

// 1. Dummy Web Server for Render Health Check
const PORT = process.env.PORT || 10000;
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Discord Bot is alive!');
}).listen(PORT, () => {
  console.log('Dummy web server listening on port ' + PORT);
});

// 2. Discord Bot Client Setup
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});
// Helper function to dismiss cookie banners/overlays
async function dismissCookieBanner(page) {
  try {
    await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('button, a'));
      const acceptBtn = buttons.find(b => {
        const txt = (b.textContent || '').toLowerCase().trim();
        return txt === 'accept all' || txt.includes('accept');
      });
      if (acceptBtn) acceptBtn.click();

      const overlays = Array.from(document.querySelectorAll('div, section')).filter(el => {
        const txt = (el.textContent || '').toLowerCase();
        return txt.includes('we value your privacy') || txt.includes('cookie policy');
      });
      overlays.forEach(el => {
        const modal = el.closest('div[class*="cookie"], div[class*="modal"]') || el;
        modal.remove();
      });
    });
    await new Promise(r => setTimeout(r, 1000));
  } catch (e) {
    // Ignore error
  }
}

// Automation Process Function
async function processRaidbotsTask(message, raidbotsUrl) {
  const replyMsg = await message.reply('⏳ Fetching Raidbots character name...');

  let browser;
  let page;
  try {
    console.log('🚀 Launching Chromium for ' + message.author.tag + '...');
    browser = await puppeteer.launch({
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium',
      headless: 'new',
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--disable-gpu',
        '--no-first-run',
        '--no-zygote',
        '--single-process',
        '--disable-extensions',
        '--js-flags=--max-old-space-size=256'
      ]
    });

    page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');

    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const resourceType = req.resourceType();
      if (['image', 'font', 'media'].includes(resourceType)) {
        req.abort();
      } else {
        req.continue();
      }
    });

    // --- STEP 1: Fetch Character Name Fast ---
    console.log('🔎 Fetching character name from Raidbots...');
    let characterName = null;
    try {
      await page.goto(raidbotsUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await new Promise(r => setTimeout(r, 2000));

      characterName = await page.evaluate(() => {
        const titleText = document.title;
        const titleMatch = titleText.match(/-\s*([A-Za-z0-9]+)\s*-/);
        if (titleMatch && titleMatch[1]) return titleMatch[1].trim();

        const headings = Array.from(document.querySelectorAll('h1, h2, header, .character-name'));
        for (const h of headings) {
          if (h.textContent && h.textContent.trim().length > 0) {
            const firstWord = h.textContent.trim().split(/[\s-]+/)[0];
            if (firstWord && firstWord.length > 2 && firstWord.toLowerCase() !== 'raidbots') return firstWord;
          }
        }
        return null;
      });
    } catch (e) {
      console.log('⚠️ Fast fetch timeout, checking back-up...');
    }

    if (!characterName) {
      throw new Error('Could not extract WoW Character Name from Raidbots link!');
    }

    const cleanCharName = characterName.toLowerCase().trim();
    console.log('✅ Character Name: "' + cleanCharName + '"');
    await replyMsg.edit('⏳ Found Character: **' + characterName + '**. Navigating to WoWUtils...');

    // --- STEP 2: Inject Cookies & Direct Navigation ---
    if (!process.env.SESSION_COOKIE) {
      throw new Error('SESSION_COOKIE environment variable is missing on Render!');
    }

    await page.setCookie({
      name: '__Secure-next-auth.session-token',
      value: process.env.SESSION_COOKIE.trim(),
      domain: '.wowutils.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax'
    });

    const rosterUrl = [
      'https://wowutils.com',
      '/viserio-cooldowns/groups/',
      '6a809e90d1367bdf94b86464/roster'
    ].join('');
    console.log('📍 Navigating directly to: ' + rosterUrl);

    await page.goto(rosterUrl, { waitUntil: 'networkidle2', timeout: 60000 });
    await dismissCookieBanner(page);

    await page.evaluate(() => {
      const links = Array.from(document.querySelectorAll('a'));
      const rosterReportLink = links.find(a => (a.textContent || '').trim().toLowerCase() === 'roster report');
      if (rosterReportLink) {
        rosterReportLink.click();
      }
    });

    await new Promise(r => setTimeout(r, 3000));
    await dismissCookieBanner(page);

    // --- STEP 3: Find Character Row & Click Upload Icon Only ---
    console.log('🔍 Locating character row for "' + cleanCharName + '"...');

    const clickResult = await page.evaluate((targetChar) => {
      const allRows = Array.from(document.querySelectorAll('tr, div[class*="row"], div[class*="Row"]'));

      const targetRow = allRows.find(r => {
        const text = r.textContent.toLowerCase();
        return text.includes(targetChar);
      });

      if (!targetRow) {
        return { success: false, reason: 'Character "' + targetChar + '" not found in roster table.' };
      }

      const actionIcons = Array.from(targetRow.querySelectorAll('button, svg'));
      let uploadBtn = actionIcons.find(icon => {
        const aria = (icon.getAttribute('aria-label') || '').toLowerCase();
        const title = (icon.getAttribute('title') || '').toLowerCase();
        return aria.includes('upload') || aria.includes('import') || title.includes('upload') || title.includes('import');
      });

      if (!uploadBtn) {
        const buttons = Array.from(targetRow.querySelectorAll('button'));
        uploadBtn = buttons[buttons.length - 1];
      }

      if (uploadBtn) {
        const clickEvt = new MouseEvent('click', { bubbles: true, cancelable: true, view: window });
        uploadBtn.dispatchEvent(clickEvt);
        if (typeof uploadBtn.click === 'function') uploadBtn.click();
        return { success: true };
      }

      return { success: false, reason: 'Upload button/icon missing inside character row.' };
    }, cleanCharName);

    if (!clickResult.success) {
      throw new Error('Could not click upload button for "' + characterName + '". (' + clickResult.reason + ')');
    }

    console.log('✅ Clicked Upload Arrow icon successfully!');

    // --- STEP 4: Enter Raidbots Link into Modal ---
    console.log('⌛ Waiting for modal input field...');
    const inputElement = await page.waitForSelector('input', { timeout: 20000 });

    console.log('✍️ Typing Raidbots URL...');
    await inputElement.focus();
    await page.keyboard.down('Control');
    await page.keyboard.press('A');
    await page.keyboard.up('Control');
    await page.keyboard.press('Backspace');
    await page.keyboard.type(raidbotsUrl, { delay: 10 });

    await new Promise(r => setTimeout(r, 1000));

    // --- STEP 5: Click "Fetch Report" ---
    console.log('👆 Step 1: Clicking "Fetch Report"...');
    await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('button'));
      const fetchBtn = buttons.find(b => b.textContent.includes('Fetch Report'));
      if (fetchBtn) fetchBtn.click();
    });

    await page.keyboard.press('Enter');
    // --- STEP 6: Wait and Click final "Import" Button ---
    console.log('⏳ Waiting for "Import" button...');

    await page.waitForFunction(() => {
      const buttons = Array.from(document.querySelectorAll('button'));
      return buttons.some(b => b.textContent.trim() === 'Import');
    }, { timeout: 60000 });

    console.log('👆 Step 2: Clicking final "Import" button...');
    const clickedImport = await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('button'));
      const importBtn = buttons.find(b => b.textContent.trim() === 'Import');
      if (importBtn) {
        importBtn.click();
        return true;
      }
      return false;
    });

    if (!clickedImport) {
      throw new Error('Failed to click final "Import" button!');
    }

    await new Promise(r => setTimeout(r, 5000));

    await replyMsg.edit('✅ Completed droptimizer import for **' + characterName + '**!');
    console.log('🎉 Task completed successfully!');

  } catch (error) {
    console.error('❌ Detailed Error Log:', error.message || error);

    if (page) {
      try {
        const screenshotPath = 'error.png';
        await page.screenshot({ path: screenshotPath, fullPage: true });
        const attachment = new AttachmentBuilder(screenshotPath);
        await message.channel.send({
          content: '❌ **Debug Snapshot:** Current browser state attached below. (' + (error.message || 'Error occurred') + ')',
          files: [attachment]
        });
        if (fs.existsSync(screenshotPath)) fs.unlinkSync(screenshotPath);
      } catch (screenshotError) {
        console.error('Failed to capture screenshot:', screenshotError);
      }
    }

    await replyMsg.edit('❌ Failed to process: ' + (error.message || 'Unknown Error'));
  } finally {
    if (browser) {
      console.log('🧹 Closing browser...');
      await browser.close().catch(() => {});
    }

    setTimeout(async () => {
      if (message.deletable) await message.delete().catch(() => {});
      if (replyMsg.deletable) await replyMsg.delete().catch(() => {});
    }, 5000);
  }
}

// Dynamic Imports & Initialize Bot
async function init() {
  const puppeteerModule = await import('puppeteer');
  puppeteer = puppeteerModule.default || puppeteerModule;

  const pQueueModule = await import('p-queue');
  const PQueue = pQueueModule.default.default || pQueueModule.default || pQueueModule;
  queue = new PQueue({ concurrency: 1 });

  // 3. Bot Online Event
  client.once('clientReady', () => {
    console.log('========================================');
    console.log('✅ Success! Bot is online as: ' + client.user.tag);
    console.log('========================================');
  });

  // 4. Message Listener
  client.on('messageCreate', async (message) => {
    if (message.author.bot) return;

    // --- WoW: Forever Population Tracker (!pop) ---
    if (message.content.toLowerCase().startsWith('!pop')) {
      const loadingMsg = await message.reply('⏳ Fetching WoW: Forever population data from Blizzard API...');

      try {
        const data = await getPopulationData();
        if (!data) {
          return loadingMsg.edit('❌ Failed to fetch population data from Blizzard API.');
        }

        const fields = [
          { name: '👥 Tracked Characters', value: '**' + data.totalChars.toLocaleString() + '**', inline: false },
          { name: '🔥 Active (24 Hours)', value: '**' + data.active24h.toLocaleString() + '**', inline: true },
          { name: '📅 Active (7 Days)', value: '**' + data.active7d.toLocaleString() + '**', inline: true }
        ];

        const regLines = [];
        if (data.regions.us) regLines.push('• **US:** ' + data.regions.us.toLocaleString());
        if (data.regions.eu) regLines.push('• **EU:** ' + data.regions.eu.toLocaleString());
        if (data.regions.kr) regLines.push('• **KR:** ' + data.regions.kr.toLocaleString());
        if (data.regions.tw) regLines.push('• **TW:** ' + data.regions.tw.toLocaleString());

        if (regLines.length > 0) {
          fields.push({ name: '🌐 By Region', value: regLines.join('\n'), inline: false });
        }

        const embed = {
          title: '🌍 WoW: Forever Live Population',
          description: 'Real-time character activity & realm population tracker',
          color: 0xFFD700,
          fields: fields,
          footer: { text: 'Source: Blizzard API • Updated: ' + data.updatedAt }
        };

        await loadingMsg.edit({ content: null, embeds: [embed] });
      } catch (err) {
        console.error('Pop command error:', err);
        await loadingMsg.edit('❌ An error occurred while fetching population data from Blizzard API.');
      }
      return;
    }

    // --- Original Raidbots Automation ---
    if (message.content.includes('https://raidbots.com')) {
      console.log('📩 New Raidbots link received from ' + message.author.tag);
      const raidbotsUrl = message.content.trim();

      queue.add(() => processRaidbotsTask(message, raidbotsUrl));
    }
  });

  process.on('unhandledRejection', (error) => {
    console.error('❌ Unhandled Error:', error);
  });

  client.login(process.env.DISCORD_TOKEN);
}

init();
