const { Client, GatewayIntentBits, AttachmentBuilder } = require('discord.js');
const http = require('http');
const fs = require('fs');

let puppeteer;
let queue;

// 100% Live Auto-Update Population Setup (Cloudflare KV + Out of Games)
const CF_WORKER_URL = [
  'https://wow-pop.',
  'kohtet-azwraith.',
  'workers.dev'
].join('');

const OOG_POP_URL = [
  'https://outof.',
  'games/realms/',
  'forever/insights/population/'
].join('');

let popCacheData = null;
let popLastFetch = 0;
const POP_CACHE_DURATION = 600 * 1000;

const CLASS_NAMES = {
  1: 'Warrior', 2: 'Paladin', 3: 'Hunter', 4: 'Rogue',
  5: 'Priest', 7: 'Shaman', 8: 'Mage', 9: 'Warlock', 11: 'Druid'
};

function formatK(num) {
  if (!num || isNaN(num)) return '0';
  if (num >= 1000) return Math.round(num / 1000).toLocaleString() + 'k';
  return num.toLocaleString();
}

async function getPopulationData() {
  const now = Date.now();
  if (popCacheData && (now - popLastFetch < POP_CACHE_DURATION)) {
    return popCacheData;
  }

  try {
    // 1. Cloudflare Worker KV မှ Sync လုပ်ထားသော Raider.IO JSON အစစ်ကို ဆွဲယူခြင်း
    const rioRes = await fetch(CF_WORKER_URL);
    if (!rioRes.ok) {
      console.error('Worker KV Status:', rioRes.status);
      return null;
    }
    const rioJson = await rioRes.json();

    // 2. Out of Games မှ Live 24h / 7d Active ဂဏန်း ဆွဲယူခြင်း
    let active24h = null;
    let active7d = null;
    try {
      const oogRes = await fetch(OOG_POP_URL, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
      });
      if (oogRes.ok) {
        const html = await oogRes.text();
        const cleanText = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
        const m24 = cleanText.match(/Played in the last 24 hours\s*([\d,]+)/i);
        const m7d = cleanText.match(/Played in the last 7 days\s*([\d,]+)/i);
        if (m24 && m24[1]) active24h = parseInt(m24[1].replace(/,/g, ''), 10);
        if (m7d && m7d[1]) active7d = parseInt(m7d[1].replace(/,/g, ''), 10);
      }
    } catch (e) {
      // Ignore secondary fetch error
    }

    popCacheData = {
      grid: rioJson.grid || [],
      factionBalance: rioJson.factionBalance || [],
      week: rioJson.week || '',
      generatedAt: (rioJson.generatedAt || new Date().toISOString()).slice(0, 10),
      active24h,
      active7d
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

    // --- WoW: Forever 100% Live Population Tracker (!pop) ---
    if (message.content.toLowerCase().startsWith('!pop')) {
      const args = message.content.trim().split(/\s+/);
      const regionKey = (args[1] || 'all').toLowerCase();
      const validRegions = ['all', 'us', 'eu', 'kr', 'tw'];

      if (!validRegions.includes(regionKey)) {
        return message.reply('⚠️ Invalid region. Use `!pop`, `!pop us`, `!pop eu`, `!pop kr`, or `!pop tw`.');
      }

      const loadingMsg = await message.reply('⏳ Fetching live WoW: Forever population data from Blizzard API...');

      try {
        const data = await getPopulationData();
        if (!data || !data.grid || data.grid.length === 0) {
          return loadingMsg.edit('❌ Failed to fetch live population data from Blizzard API.');
        }

        const filtered = regionKey === 'all'
          ? data.grid
          : data.grid.filter(r => r.region === regionKey);

        const totalAlly = filtered.reduce((s, r) => s + r.alliance, 0);
        const totalHorde = filtered.reduce((s, r) => s + r.horde, 0);
        const grandTotal = totalAlly + totalHorde;

        const allyPct = ((totalAlly / grandTotal) * 100).toFixed(1);
        const hordePct = ((totalHorde / grandTotal) * 100).toFixed(1);

        // Ruleset Breakdown (Normal, PvP, RP, RP-PvP)
        const rulesetOrder = ['normal', 'pvp', 'rp', 'pvp-rp'];
        const rulesetLabels = { normal: 'Normal', pvp: 'PvP', rp: 'RP', 'pvp-rp': 'RP-PvP' };
        const rulesetLines = [];

        for (const rs of rulesetOrder) {
          const rows = filtered.filter(r => r.ruleset === rs);
          const rsA = rows.reduce((s, r) => s + r.alliance, 0);
          const rsH = rows.reduce((s, r) => s + r.horde, 0);
          const rsSum = rsA + rsH;
          if (rsSum > 0) {
            const aP = ((rsA / rsSum) * 100).toFixed(1);
            const hP = ((rsH / rsSum) * 100).toFixed(1);
            rulesetLines.push('• **' + rulesetLabels[rs] + ':** ' + formatK(rsSum) + ' (🔵 ' + aP + '% / 🔴 ' + hP + '%)');
          }
        }

        const fields = [
          {
            name: '⚖️ Faction Balance (' + (regionKey === 'all' ? 'ALL REGIONS' : regionKey.toUpperCase() + ' REGION') + ')',
            value: '🔵 **Alliance:** ' + allyPct + '% (' + totalAlly.toLocaleString() + ')\n🔴 **Horde:** ' + hordePct + '% (' + totalHorde.toLocaleString() + ')',
            inline: false
          },
          {
            name: '⚔️ Ruleset Breakdown',
            value: rulesetLines.join('\n'),
            inline: false
          }
        ];

        // Global (!pop) ကြည့်သည့်အခါ Region ၄ ခု အကျဉ်းချုပ် နှင့် Top 3 Classes ပြပေးခြင်း
        if (regionKey === 'all') {
          const regLines = ['eu', 'us', 'kr', 'tw'].map(reg => {
            const rows = data.grid.filter(r => r.region === reg);
            const rA = rows.reduce((s, r) => s + r.alliance, 0);
            const rH = rows.reduce((s, r) => s + r.horde, 0);
            const rSum = rA + rH;
            const aP = ((rA / rSum) * 100).toFixed(1);
            const hP = ((rH / rSum) * 100).toFixed(1);
            return '• **' + reg.toUpperCase() + ':** ' + formatK(rSum) + ' (🔵 ' + aP + '% / 🔴 ' + hP + '%)';
          });
          fields.push({ name: '🌐 Region Overview', value: regLines.join('\n'), inline: false });

          if (data.factionBalance && data.factionBalance.length > 0) {
            const classTotals = {};
            for (const item of data.factionBalance) {
              classTotals[item.classId] = (classTotals[item.classId] || 0) + item.characters;
            }
            const topClasses = Object.entries(classTotals)
              .sort((a, b) => b[1] - a[1])
              .slice(0, 3)
              .map(([cid, count]) => '**' + (CLASS_NAMES[cid] || ('Class ' + cid)) + '**: ' + formatK(count))
              .join(' • ');
            fields.push({ name: '🏆 Top 3 Played Classes', value: topClasses, inline: false });
          }
        }

        if (data.active24h && data.active7d) {
          fields.push(
            { name: '🔥 Live Active (24h)', value: '**' + data.active24h.toLocaleString() + '**', inline: true },
            { name: '📅 Live Active (7d)', value: '**' + data.active7d.toLocaleString() + '**', inline: true }
          );
        }

        const titleLabel = regionKey === 'all' ? 'ALL REGIONS' : regionKey.toUpperCase() + ' REGION';

        const embed = {
          title: '🌍 WoW: Forever Live Population — ' + titleLabel,
          description: '**Total Tracked Characters:** ' + grandTotal.toLocaleString() + '\n*Filter: `!pop` | `!pop us` | `!pop eu` | `!pop kr` | `!pop tw`*',
          color: 0xFFD700,
          fields: fields,
          footer: { text: 'Source: Blizzard API • Snapshot: ' + data.generatedAt }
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
