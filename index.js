const { Client, GatewayIntentBits, AttachmentBuilder } = require('discord.js');
const http = require('http');
const fs = require('fs');

let puppeteer;
let queue;

// Population Tracker Setup (Intercepting live page network response to bypass 403)
const POP_PAGE_URL = [
  'https://forever.',
  'raiderio.com',
  '/population'
].join('');

let popCacheData = null;
let popLastFetch = 0;
const POP_CACHE_DURATION = 3600 * 1000;

const CLASS_NAMES = {
  1: 'Warrior',
  2: 'Paladin',
  3: 'Hunter',
  4: 'Rogue',
  5: 'Priest',
  7: 'Shaman',
  8: 'Mage',
  9: 'Warlock',
  11: 'Druid'
};

async function getPopulationData() {
  const now = Date.now();
  if (popCacheData && (now - popLastFetch < POP_CACHE_DURATION)) {
    return popCacheData;
  }

  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium',
      headless: 'new',
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--no-zygote',
        '--single-process'
      ]
    });

    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');

    let capturedJson = null;

    // Website ဖွင့်လိုက်ချိန် Background မှ အလိုအလျောက် ခေါ်သော /api/population Response ကို စောင့်ဖမ်းခြင်း
    page.on('response', async (response) => {
      const url = response.url();
      if (url.includes('/api/population') && response.status() === 200) {
        try {
          capturedJson = await response.json();
        } catch (e) {
          // Ignore parse error
        }
      }
    });

    await page.goto(POP_PAGE_URL, { waitUntil: 'networkidle2', timeout: 45000 });

    // Response ဝင်လာရန် ခဏစောင့်ခြင်း
    if (!capturedJson) {
      await new Promise(r => setTimeout(r, 3000));
    }

    if (capturedJson && capturedJson.grid) {
      popCacheData = capturedJson;
      popLastFetch = now;
      return popCacheData;
    }

    console.error('Blizzard API Error: Could not capture JSON from page.');
    return null;
  } catch (err) {
    console.error('Puppeteer fetch error:', err.message || err);
    return null;
  } finally {
    if (browser) await browser.close().catch(() => {});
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

    const rosterUrl = 'https://wowutils.com';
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
      const filterArg = (args[1] || 'all').toLowerCase();
      const loadingMsg = await message.reply('⏳ Fetching WoW: Forever population data from Blizzard API...');

      try {
        const data = await getPopulationData();
        if (!data || !data.grid) {
          return loadingMsg.edit('❌ Failed to fetch population data from Blizzard API.');
        }

        const validRegions = ['us', 'eu', 'kr', 'tw'];
        const validRulesets = ['normal', 'pvp', 'rp', 'pvp-rp'];
        let filteredGrid = [];
        let titleSuffix = '';

        if (validRegions.includes(filterArg)) {
          filteredGrid = data.grid.filter(r => r.region === filterArg);
          titleSuffix = '(' + filterArg.toUpperCase() + ' Region)';
        } else if (validRulesets.includes(filterArg)) {
          filteredGrid = data.grid.filter(r => r.ruleset === filterArg);
          titleSuffix = '(' + filterArg.toUpperCase() + ' Ruleset)';
        } else if (filterArg === 'all') {
          filteredGrid = data.grid;
          titleSuffix = '(Global - All Regions)';
        } else {
          return loadingMsg.edit('⚠️ Invalid filter. Use !pop, !pop us, !pop eu, !pop tw, !pop kr, !pop pvp, or !pop normal.');
        }

        const totalAlliance = filteredGrid.reduce((sum, r) => sum + r.alliance, 0);
        const totalHorde = filteredGrid.reduce((sum, r) => sum + r.horde, 0);
        const totalChars = totalAlliance + totalHorde;

        if (totalChars === 0) {
          return loadingMsg.edit('❌ No population data found for the selected filter.');
        }

        const allyPct = ((totalAlliance / totalChars) * 100).toFixed(1);
        const hordePct = ((totalHorde / totalChars) * 100).toFixed(1);

        let breakdownText = '';
        if (filterArg === 'all') {
          breakdownText = ['eu', 'us', 'kr', 'tw'].map(reg => {
            const regTotal = data.grid
              .filter(r => r.region === reg)
              .reduce((sum, r) => sum + r.alliance + r.horde, 0);
            return '• **' + reg.toUpperCase() + ':** ' + regTotal.toLocaleString();
          }).join('\n');
        } else {
          breakdownText = filteredGrid.map(r => {
            const rowSum = r.alliance + r.horde;
            return '• **' + r.region.toUpperCase() + ' - ' + r.ruleset.toUpperCase() + ':** ' + rowSum.toLocaleString() + ' (A: ' + r.alliance.toLocaleString() + ' | H: ' + r.horde.toLocaleString() + ')';
          }).join('\n');
        }

        const fields = [
          { name: '🦁 Alliance', value: '**' + totalAlliance.toLocaleString() + '** (' + allyPct + '%)', inline: true },
          { name: '🪓 Horde', value: '**' + totalHorde.toLocaleString() + '** (' + hordePct + '%)', inline: true },
          { name: filterArg === 'all' ? '🌐 By Region' : '📊 Detailed Breakdown', value: breakdownText, inline: false }
        ];

        if (filterArg === 'all' && data.factionBalance) {
          const classTotals = {};
          for (const item of data.factionBalance) {
            classTotals[item.classId] = (classTotals[item.classId] || 0) + item.characters;
          }
          const topClasses = Object.entries(classTotals)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 3)
            .map(([cid, count]) => '**' + (CLASS_NAMES[cid] || ('Class ' + cid)) + '**: ' + count.toLocaleString())
            .join(' | ');
          fields.push({ name: '🏆 Top 3 Most Played Classes', value: topClasses, inline: false });
        }

        const embed = {
          title: '🌍 WoW: Forever Population ' + titleSuffix,
          description: '**Total Tracked Characters:** ' + totalChars.toLocaleString() + '\n📅 Data Week: ' + (data.week || 'N/A'),
          color: 0xFFD700,
          fields: fields,
          footer: { text: 'Source: Blizzard API • Updated: ' + (data.generatedAt || '').slice(0, 10) }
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
