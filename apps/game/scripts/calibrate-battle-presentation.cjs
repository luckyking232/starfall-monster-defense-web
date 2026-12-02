// Independent control for the foreground sensor. A second canvas keeps changing
// while the battle surface is frozen; only the latter has a tag.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
const { startPresentationProbe } = require('./lib/desktop-presentation.cjs');

async function main() {
  const output = process.argv[2];
  assert(output && !fs.existsSync(output),'Supply a fresh output JSON path');
  const browser = await chromium.launch({channel:'msedge',headless:false,
    args:['--disable-background-networking','--no-proxy-server','--window-position=0,0']});
  let probe;
  try {
    const page = await browser.newPage({viewport:{width:1334,height:750},deviceScaleFactor:1});
    await page.setContent('<style>*{margin:0}canvas{position:absolute;inset:0}</style>' +
      '<canvas aria-label="战场画面" width="1334" height="750"></canvas><canvas id="hud" width="1334" height="750"></canvas>');
    await page.bringToFront();
    probe = await startPresentationProbe({page});
    const control = await page.evaluate(() => new Promise(resolve => {
      const world = document.querySelector('canvas').getContext('2d');
      const hud = document.getElementById('hud').getContext('2d');
      const begin = performance.now();
      let next = 0, submitId = 0, hudFrames = 0, freezeStart = 0;
      function tick(now) {
        const elapsed = now-begin, epoch = performance.timeOrigin+now;
        hud.clearRect(750,200,200,100);
        hud.fillRect(750+(hudFrames++%80),200,60,60);
        if (elapsed>=2000 && !freezeStart) freezeStart = epoch;
        const frozen = elapsed>=2000 && elapsed<4400;
        if (elapsed>=next && !frozen) {
          world.fillStyle = 'rgb('+(submitId%200)+',90,110)';
          world.fillRect(0,0,1334,750);
          window.dispatchEvent(new CustomEvent('starfall:world-submit',{detail:{at:epoch,submitId:++submitId}}));
          next=elapsed+80;
        }
        if (elapsed<6500) requestAnimationFrame(tick);
        else resolve({freezeStart, freezeEnd:performance.timeOrigin+begin+4400, submitted:submitId, hudFrames});
      }
      requestAnimationFrame(tick);
    }));
    const stored = await probe.stop(); probe = null;
    const frames = stored.frames;
    const before = frames.filter(frame => frame.at<control.freezeStart);
    const during = frames.filter(frame => frame.at>control.freezeStart+150 && frame.at<control.freezeEnd);
    const after = frames.filter(frame => frame.at>=control.freezeEnd);
    const result = {control,stored,before:before.length,during:during.length,after:after.length};
    fs.writeFileSync(output,JSON.stringify(result),{flag:'wx'});
    assert(!stored.unavailableReason,stored.unavailableReason);
    assert(before.length>=3 && during.length===0 && after.length>=3,'HUD-only freeze calibration failed');
    console.log(JSON.stringify({before:before.length,during:during.length,after:after.length,hudFrames:control.hudFrames}));
  } finally {
    if (probe) await probe.stop();
    await browser.close();
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
