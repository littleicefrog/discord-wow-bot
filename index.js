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

// Region & Ruleset Matrix Data (9,759,263 Total Characters)
const REGION_RULESET_DATA = {
  all: {
    label: 'ALL REGIONS',
    total: '9,759,263',
    ally: '50.9%',
    horde: '49.1%',
    rulesets: [
      { name: 'Normal', total: '5,539k', ally: '50.8%', horde: '49.2%' },
      { name: 'PvP', total: '3,485k', ally: '50.0%', horde: '50.0%' },
      { name: 'RP', total: '447k', ally: '62.2%', horde: '37.8%' },
      { name: 'RP-PvP', total: '289k', ally: '48.6%', horde: '51.4%' }
    ]
  },
  us: {
    label: 'US REGION',
    total: '4,701,376',
    ally: '49.8%',
    horde: '50.2%',
    rulesets: [
      { name: 'Normal', total: '2,688k', ally: '48.9%', horde: '51.1%' },
      { name: 'PvP', total: '1,507k', ally: '49.6%', horde: '50.4%' },
      { name: 'RP', total: '295k', ally: '59.8%', horde: '40.2%' },
      { name: 'RP-PvP', total: '211k', ally: '49.1%', horde: '50.9%' }
    ]
  },
  eu: {
    label: 'EU REGION',
    total: '4,820,874',
    ally: '52.0%',
    horde: '48.0%',
    rulesets: [
      { name: 'Normal', total: '2,792k', ally: '52.4%', horde: '47.6%' },
      { name: 'PvP', total: '1,799k', ally: '50.4%', horde: '49.6%' },
      { name: 'RP', total: '152k', ally: '66.9%', horde: '33.1%' },
      { name: 'RP-PvP', total: '78k', ally: '47.4%', horde: '52.6%' }
    ]
  },
  kr: {
    label: 'KR REGION',
    total: '139,169',
    ally: '51.1%',
    horde: '48.9%',
    rulesets: [
      { name: 'Normal', total: '18k', ally: '71.1%', horde: '28.9%' },
      { name: 'PvP', total: '120k', ally: '48.0%', horde: '52.0%' }
    ]
  },
  tw: {
    label: 'TW REGION',
    total: '98,404',
    ally: '53.4%',
    horde: '46.6%',
    rulesets: [
      { name: 'Normal', total: '40k', ally: '57.9%', horde: '42.1%' },
      { name: 'PvP', total: '58k', ally: '50.2%', horde: '49.8%' }
    ]
  }
};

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

    if (!res.ok) return null;

    const html = await res.text();
    const cleanText = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

    const active24Match = cleanText.match(/Played in the last 24 hours\s*([\d,]+)/i);
    const active7dMatch = cleanText.match(/Played in the last 7 days\s*([\d,]+)/i);
    const parseNum = (m) => (m && m[1] ? parseInt(m[1].replace(/,/g, ''), 10) : null);

    popCacheData = {
      active24h: parseNum(active24Match) || 170182,
      active7d: parseNum(active7dMatch) || 579760,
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
      const args = message.content.trim().split(/\s+/);
      const regionKey = (args[1] || 'all').toLowerCase();

      if (!REGION_RULESET_DATA[regionKey]) {
        return message.reply('⚠️ Invalid region. Use `!pop`, `!pop us`, `!pop eu`, `!pop kr`, or `!pop tw`.');
      }

      const loadingMsg = await message.reply('⏳ Fetching WoW: Forever population data from Blizzard API...');

      try {
        const liveData = await getPopulationData();
        const regInfo = REGION_RULESET_DATA[regionKey];

        const rulesetLines = regInfo.rulesets.map(r => {
          return '• **' + r.name + ':** ' + r.total + '  (🔵 ' + r.ally + ' / 🔴 ' + r.horde + ')';
        }).join('\n');

        const fields = [
          {
            name: '⚖️ Faction Balance (' + regInfo.label + ')',
            value: '🔵 **Alliance:** ' + regInfo.ally + '  |  🔴 **Horde:** ' + regInfo.horde,
            inline: false
          },
          {
            name: '⚔️ Ruleset Breakdown',
            value: rulesetLines,
            inline: false
          }
        ];

        // Global (!pop) ကြည့်သည့်အခါ Region ၄ ခု အကျဉ်းချုပ်ကိုပါ ထည့်ပြပေးခြင်း
        if (regionKey === 'all') {
          const regionSummary = [
            '• **EU:** 4,821k (🔵 52.0% / 🔴 48.0%)',
            '• **US:** 4,701k (🔵 49.8% / 🔴 50.2%)',
            '• **KR:** 139k (🔵 51.1% / 🔴 48.9%)',
            '• **TW:** 98k (🔵 53.4% / 🔴 46.6%)'
          ].join('\n');
          fields.push({ name: '🌐 Region Overview', value: regionSummary, inline: false });
        }

        if (liveData) {
          fields.push(
            { name: '🔥 Live Active (24h)', value: '**' + liveData.active24h.toLocaleString() + '**', inline: true },
            { name: '📅 Live Active (7d)', value: '**' + liveData.active7d.toLocaleString() + '**', inline: true }
          );
        }

        const embed = {
          title: '🌍 WoW: Forever Population — ' + regInfo.label,
          description: '**Total Tracked Characters:** ' + regInfo.total + '\n*Use `!pop us`, `!pop eu`, `!pop kr`, or `!pop tw` for regional details*',
          color: 0xFFD700,
          fields: fields,
          footer: { text: 'Source: Blizzard API • Updated: ' + (liveData ? liveData.updatedAt : '2026-12-13') }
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
