// ==UserScript==
// @name         Hook Render Watermark Canvas For New 河畔
// @namespace    http://tampermonkey.net/
// @version      2026.12.05
// @description  通过hook转base64的filltext修改页面水印内容；支持最优大小（超阈值自动二分压缩至恰好小于阈值）与自定义压缩等级
// @author       LHC
// @match        https://river-side.cc/*
// @license      GPL-3.0-or-later
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @run-at       document-start
// ==/UserScript==

(function () {
    'use strict';

    /* 关键修复：带 @grant 的 Tampermonkey 脚本运行在隔离沙箱世界，
     * 普通 window 只是沙箱副本，改 window.Worker / 站点设置 / canvas 原型
     * 页面主世界全都看不见，压缩照旧发生。
     * 所有 hook 必须挂到 unsafeWindow（页面真实全局对象）上。 */
    const pageWin = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;

    /* ============================================================
     * 一、配置存储（GM 优先，localStorage 兜底）
     * ============================================================ */
    const CONFIG_KEY = 'rs_watermark_compress_cfg';
    // 实测：服务端会对超过约 1MB 的上传原图做二次压缩（尺寸减半 + 低质量基线重编码）
    // bestsize（最优大小）即为此设计：小于阈值原图直传，大于阈值用二分法
    // 把质量参数逼近到“恰好小于阈值”，既保住最高画质又不触发服务端强压
    const DEFAULT_CFG = {
        mode: 'bestsize',    // bestsize=最优大小：≤阈值直传，>阈值二分压缩至恰好小于阈值；quality=一律按参数压缩
        encodeQuality: 90,   // quality 模式的编码质量（1-100）
        resizeTarget: 1920,  // 宽度超过该像素值时缩放到该值；0 = 默认1920
        serverThreshold: 1022976, // 阈值（字节，999KB，低于服务端约 1MB 触发线）
    };

    function loadConfig() {
        let cfg = null;
        try { cfg = GM_getValue(CONFIG_KEY, null); } catch (e) {}
        if (!cfg) {
            try { cfg = JSON.parse(localStorage.getItem(CONFIG_KEY) || 'null'); } catch (e) {}
        }
        cfg = cfg || {};
        // 配置迁移：旧 smart/skip 已被 bestsize（最优大小）取代
        if (cfg.mode === 'smart' || cfg.mode === 'skip') cfg.mode = 'bestsize';
        if (!cfg.mode && typeof cfg.skipCompress === 'boolean') cfg.mode = 'bestsize';
        delete cfg.skipCompress;
        return Object.assign({}, DEFAULT_CFG, cfg);
    }

    function saveConfig(cfg) {
        try { GM_setValue(CONFIG_KEY, cfg); } catch (e) {}
        try { localStorage.setItem(CONFIG_KEY, JSON.stringify(cfg)); } catch (e) {}
    }

    /* ============================================================
     * 二、压缩控制层 1：锁定 Discourse 站点设置（site-settings）
     *     用 getter 锁定属性，站点后续重置也会被覆盖
     * ============================================================ */
    function lockSetting(obj, key, value) {
        try {
            Object.defineProperty(obj, key, {
                configurable: true,
                enumerable: true,
                get() { return value; },
            });
            return true;
        } catch (e) {
            try { obj[key] = value; return true; } catch (e2) { return false; }
        }
    }

    function findSiteSettings() {
        // 常规入口：Discourse 暴露的应用容器（必须在页面主世界查找）
        try {
            const app = pageWin.Discourse;
            if (app && app.__container__) {
                const s = app.__container__.lookup('service:site-settings');
                if (s) return s;
            }
        } catch (e) {}
        // 兜底入口：Ember 应用实例
        try {
            const names = ['emberApplication', 'EmberENV'];
            for (const n of names) {
                const app = pageWin[n];
                if (app && app.__container__) {
                    const s = app.__container__.lookup('service:site-settings');
                    if (s) return s;
                }
            }
        } catch (e) {}
        return null;
    }

    function applyCompressOverrides() {
        const cfg = loadConfig();
        const settings = findSiteSettings();
        if (!settings) return false;

        const rt = Number(cfg.resizeTarget);
        const resizeOk = Number.isFinite(rt) && rt > 0;

        // bestsize / quality 模式：优化管线保持开启。
        // bestsize 的实际决策（直传 or 二分压缩）全部在 Worker 拦截层完成，
        // 这里只负责把站点自身的压缩参数接管为我们的默认值。
        lockSetting(settings, 'composer_media_optimization_image_enabled', true);
        lockSetting(settings, 'composer_media_optimization_image_convert_enabled', true);
        lockSetting(settings, 'composer_media_optimization_image_bytes_optimization_threshold', 524288);
        lockSetting(settings, 'composer_media_optimization_gif_conversion_threshold', 512000);
        if (resizeOk) {
            lockSetting(settings, 'composer_media_optimization_image_resize_dimensions_threshold', rt);
            lockSetting(settings, 'composer_media_optimization_image_resize_width_target', rt);
        }

        const q = Number(cfg.encodeQuality);
        if (Number.isFinite(q) && q >= 1 && q <= 100) {
            // encode_quality 为 0 时站点会回退读 image_quality，两个一起锁
            lockSetting(settings, 'composer_media_optimization_image_encode_quality', q);
            lockSetting(settings, 'image_quality', q);
        }
        return true;
    }

    // 轮询等待应用启动完成（SPA 场景设置对象常驻，锁定一次即可长期生效）
    (function tryApplyLoop() {
        let tries = 0;
        const timer = setInterval(() => {
            tries++;
            if (applyCompressOverrides() || tries > 120) clearInterval(timer);
        }, 1000);
        applyCompressOverrides();
    })();

    /* ============================================================
     * 三、压缩控制层 2：Worker postMessage 拦截（核心执行层）
     *     bestsize 流程：
     *       1) 文件 ≤ 阈值 → 伪造 skipped 回执，原图直传
     *       2) 文件 > 阈值 → 本地 canvas 二分搜索“恰好小于阈值的最高质量”，
     *          用伪造 file 回执把结果送回站点上传流
     * ============================================================ */
    function patchWorkerInstance(worker) {
        if (worker.__rsPatched) return;
        try { worker.__rsPatched = true; } catch (e) { return; }
        const originalPostMessage = worker.postMessage.bind(worker);

        worker.postMessage = function (data, transfer) {
            try {
                const cfg = loadConfig();
                const isConvertMsg = data && typeof data === 'object' &&
                    (data.type === 'convert' || data.type === 'convertAnimated') &&
                    data.settings && typeof data.settings === 'object';

                if (isConvertMsg) {
                    const buf = data.file; // ArrayBuffer（主线程已 transfer，所有权已转移）
                    const size = (buf && buf.byteLength) || data.originalFileSize || 0;
                    const threshold = Number(cfg.serverThreshold) || 1022976;

                    if (cfg.mode === 'bestsize' && size > 0 && size <= threshold) {
                        // ≤ 阈值：伪造 skipped，主线程保留原文件继续上传
                        setTimeout(() => {
                            try {
                                worker.dispatchEvent(new MessageEvent('message', {
                                    data: { type: 'skipped', fileId: data.fileId, fileName: data.fileName || '' },
                                }));
                            } catch (e) {}
                        }, 0);
                        return;
                    }

                    // > 阈值（或 quality 模式）：本地二分压缩
                    if (cfg.mode === 'bestsize') {
                        bestSizeCompress(buf, data.fileName || 'image.jpg', threshold, cfg.resizeTarget).then((result) => {
                            if (result) {
                                // 伪造成功回执：与 Squoosh worker 的 file 消息结构一致
                                setTimeout(() => {
                                    try {
                                        worker.dispatchEvent(new MessageEvent('message', {
                                            data: {
                                                type: 'file',
                                                file: result.buffer,
                                                fileName: result.fileName,
                                                fileId: data.fileId,
                                                outputType: 'image/jpeg',
                                            },
                                        }));
                                    } catch (e) {}
                                }, 0);
                            } else {
                                // 压缩失败（含 GIF 等不支持格式）：伪造 skipped 保底
                                setTimeout(() => {
                                    try {
                                        worker.dispatchEvent(new MessageEvent('message', {
                                            data: { type: 'skipped', fileId: data.fileId, fileName: data.fileName || '' },
                                        }));
                                    } catch (e) {}
                                }, 0);
                            }
                        });
                        return; // 不转发给真 worker，等本地压缩完成
                    }

                    // quality 模式：改写参数后走站点原生 Squoosh 管线
                    const q = Number(cfg.encodeQuality);
                    if (Number.isFinite(q) && q >= 1 && q <= 100) {
                        data.settings.encode_quality = q;
                    }
                    const rt = Number(cfg.resizeTarget);
                    if (Number.isFinite(rt) && rt > 0) {
                        data.settings.resize_target = rt;
                        data.settings.resize_threshold = rt;
                    }
                }
            } catch (e) {
                // 任何异常都不影响原始上传流程
            }
            return originalPostMessage(data, transfer);
        };
    }

    /* 最优大小压缩器：预估 + 二分搜索恰好小于阈值的最高 JPEG 质量。
     * 先用 1 张低质量探测图建立“质量→字节数”的粗略比例模型，
     * 再由模型反推初始质量，最后二分收敛（一般 3-5 次编码即可命中）。 */
    function bestSizeCompress(buffer, fileName, threshold, resizeTarget) {
        return new Promise(async (resolve) => {
            let cleanup = () => {};
            try {
                const blob = new Blob([buffer]);
                // GIF 走 convertAnimated 且转 WebP，canvas 无法保动画，直接放弃交由直传
                if (/gif/i.test(fileName) || blob.size <= threshold) return resolve(null);

                const bitmap = await createImageBitmap(blob);
                cleanup = () => { try { bitmap.close && bitmap.close(); } catch (e) {} };
                const maxDim = Math.max(bitmap.width, bitmap.height);
                const rt = Number(resizeTarget);
                const targetDim = (Number.isFinite(rt) && rt > 0) ? rt : 1920;
                const scale = Math.min(1, targetDim / maxDim);

                const canvas = document.createElement('canvas');
                canvas.width = Math.max(1, Math.round(bitmap.width * scale));
                canvas.height = Math.max(1, Math.round(bitmap.height * scale));
                const ctx = canvas.getContext('2d');
                ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
                cleanup();

                const encodeAt = (quality) => new Promise((res) => {
                    try { canvas.toBlob(res, 'image/jpeg', quality); } catch (e) { res(null); }
                });

                // 第 0 步：探测。q=40 编码一次，建立字节数比例模型
                let probe = await encodeAt(0.4);
                if (!probe || probe.size === 0) return resolve(null);

                // 比例模型：jpeg 字节数随质量近似单调递增，用探测点反推初值
                // probeQ4Bytes / 0.4² ≈ 任意 q 下的字节数（经验系数），粗估后二分修正
                let lo = 0.05, hi = 0.98, best = null;
                const estQ = Math.sqrt(0.4 * 0.4 * threshold / probe.size); // 反解 q 使 est(q) = threshold
                if (Number.isFinite(estQ) && estQ > 0.05 && estQ < 0.98) {
                    // 用模型初值直接编码一次，可能一步命中
                    const t = await encodeAt(estQ);
                    if (t && t.size > 0 && t.size <= threshold) { best = t; lo = estQ; hi = 0.98; }
                    else if (t && t.size > threshold) { hi = estQ; }
                    else { lo = estQ; }
                }

                // 二分：在 [lo, hi] 内找 ≤ threshold 的最大质量
                let iter = 0;
                while (hi - lo > 0.02 && iter < 8) {
                    iter++;
                    const mid = (lo + hi) / 2;
                    const t = await encodeAt(mid);
                    if (t && t.size > 0 && t.size <= threshold) { best = t; lo = mid; }
                    else { hi = mid; }
                }

                if (!best) {
                    // 极端情况：q=0.05 仍超阈值 → 缩小尺寸再压一轮
                    const c2 = document.createElement('canvas');
                    const s2 = Math.sqrt(threshold / (probe.size || 1)) * 0.9;
                    c2.width = Math.max(1, Math.round(canvas.width * Math.min(1, s2)));
                    c2.height = Math.max(1, Math.round(canvas.height * Math.min(1, s2)));
                    const ctx2 = c2.getContext('2d');
                    ctx2.drawImage(canvas, 0, 0, c2.width, c2.height);
                    const t = await new Promise((res) => { try { c2.toBlob(res, 'image/jpeg', 0.6); } catch (e) { res(null); } });
                    if (t && t.size > 0 && t.size <= threshold) {
                        best = t;
                    } else {
                        // 最终兜底：q=0.05 原尺寸
                        best = await encodeAt(0.05);
                    }
                }

                if (!best || best.size === 0 || best.size > threshold * 1.02) return resolve(null);

                const baseName = (fileName || 'image').replace(/\.[^.]+$/, '');
                const outBuf = await best.arrayBuffer();
                resolve({ buffer: outBuf, fileName: baseName + '.jpg' });
            } catch (e) {
                try { cleanup(); } catch (e2) {}
                resolve(null);
            }
        });
    }

    /* 兜底压缩器：不依赖站点任何代码结构，纯 canvas 实现。
     * worker 路径失效时，在文件进入上传流程前完成 bestsize 压缩。 */
    async function fallbackCompress(file, cfg) {
        if (file.size <= cfg.serverThreshold) return file; // 小图直传
        const result = await bestSizeCompress(await file.arrayBuffer(), file.name,
            Number(cfg.serverThreshold) || 1022976, cfg.resizeTarget);
        if (result) return new File([result.buffer], result.fileName, { type: 'image/jpeg' });
        return file;
    }

    // 拦截 composer 文件选择入口，为 worker 路径失效场景提供兜底
    function installFileInputFallback() {
        const hookChange = (input) => {
            if (!input || input.__rsHooked) return;
            try { input.__rsHooked = true; } catch (e) { return; }
            input.addEventListener('change', async () => {
                const cfg = loadConfig();
                if (cfg.mode !== 'bestsize') return;
                const files = input.files;
                if (!files || !files.length) return;
                const dt = new DataTransfer();
                let changed = false;
                for (const f of files) {
                    const out = await fallbackCompress(f, cfg);
                    dt.items.add(out);
                    if (out !== f) changed = true;
                }
                if (changed) { try { input.files = dt.files; } catch (e) {} }
            }, true);
        };
        // composer 输入框是动态创建的，用事件委托在捕获阶段统一处理
        document.addEventListener('change', (e) => {
            const t = e.target;
            if (t && t.tagName === 'INPUT' && t.type === 'file' && /image|file/i.test(t.accept || '')) {
                hookChange(t);
            }
        }, true);
    }
    installFileInputFallback();

    const OriginalWorker = pageWin.Worker;
    if (OriginalWorker) {
        const PatchedWorker = function (scriptURL, options) {
            const w = new OriginalWorker(scriptURL, options);
            patchWorkerInstance(w);
            return w;
        };
        try { PatchedWorker.prototype = OriginalWorker.prototype; } catch (e) {}
        try { Object.defineProperty(pageWin, 'Worker', { value: PatchedWorker, writable: true, configurable: true }); } catch (e) {}
    }

    /* ============================================================
     * 四、极简配置页（油猴菜单打开，站点内浮层）
     * ============================================================ */
    let panelEl = null;

    function closePanel() {
        if (panelEl) { panelEl.remove(); panelEl = null; }
    }

    function openPanel() {
        if (panelEl) { closePanel(); return; }
        if (!document.body) { alert('页面尚未加载完成，请稍后再试'); return; }

        const cfg = loadConfig();
        panelEl = document.createElement('div');
        panelEl.id = '__rs_cfg_panel';
        panelEl.innerHTML = `
            <div class="__rs_cfg_title">河畔脚本设置<span class="__rs_cfg_close">×</span></div>
            <div class="__rs_cfg_row __rs_cfg_col __rs_cfg_mode">
                <span>压缩模式</span>
                <select id="__rs_cfg_mode">
                    <option value="bestsize">最优大小（推荐）：≤阈值原图直传，>阈值自动二分压缩至恰好小于阈值</option>
                    <option value="quality">自定义：所有图片按下方质量参数压缩</option>
                </select>
            </div>
            <div class="__rs_cfg_row __rs_cfg_col" id="__rs_q_row">
                <span>图片编码质量 encode_quality（1-100，仅自定义模式）</span>
                <input type="number" id="__rs_cfg_quality" min="1" max="100" step="1">
            </div>
            <div class="__rs_cfg_row __rs_cfg_col">
                <span>缩放目标宽度 resize_target（像素，超过才缩放，默认1920）</span>
                <input type="number" id="__rs_cfg_resize" min="0" max="16384" step="1">
            </div>
            <div class="__rs_cfg_row __rs_cfg_col">
                <span>直传阈值（字节，默认999KB=1022976，低于服务端约1MB触发线）</span>
                <input type="number" id="__rs_cfg_server_th" min="10240" step="10240">
            </div>
            <div class="__rs_cfg_btns">
                <button id="__rs_cfg_save">保存并立即生效</button>
                <button id="__rs_cfg_reset">恢复默认</button>
            </div>
            <div class="__rs_cfg_tip">最优大小：实测服务端对超约1MB的上传图强制减半重压缩，脚本把大图恰好压到阈值下以规避之。设置对新上传图片立即生效。</div>
        `;
        document.body.appendChild(panelEl);

        const style = document.createElement('style');
        style.textContent = `
            #__rs_cfg_panel{position:fixed;top:60px;right:20px;z-index:2147483646;width:300px;
                background:#fff;border:1px solid #d0d5dd;border-radius:10px;padding:14px;
                font:13px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#1f2937;
                box-shadow:0 8px 24px rgba(0,0,0,.18)}
            #__rs_cfg_panel .__rs_cfg_title{font-weight:600;font-size:14px;margin-bottom:10px;
                display:flex;justify-content:space-between;align-items:center}
            #__rs_cfg_panel .__rs_cfg_close{cursor:pointer;color:#9ca3af;font-size:18px;padding:0 4px}
            #__rs_cfg_panel .__rs_cfg_close:hover{color:#111}
            #__rs_cfg_panel .__rs_cfg_row{display:flex;align-items:center;gap:6px;margin:8px 0}
            #__rs_cfg_panel .__rs_cfg_col{flex-direction:column;align-items:stretch;gap:4px;color:#4b5563}
            #__rs_cfg_panel input[type=number],#__rs_cfg_panel select{border:1px solid #d0d5dd;border-radius:6px;padding:4px 8px;font-size:13px;background:#fff}
            #__rs_cfg_panel input[type=checkbox]{width:16px;height:16px}
            #__rs_cfg_panel .__rs_cfg_btns{display:flex;gap:8px;margin-top:12px}
            #__rs_cfg_panel button{flex:1;border:none;border-radius:6px;padding:6px 0;font-size:13px;cursor:pointer}
            #__rs_cfg_panel #__rs_cfg_save{background:#2563eb;color:#fff}
            #__rs_cfg_panel #__rs_cfg_reset{background:#f3f4f6;color:#374151;border:1px solid #d0d5dd}
            #__rs_cfg_panel .__rs_cfg_tip{margin-top:10px;color:#9ca3af;font-size:11px}
            #__rs_cfg_panel .__rs_cfg_saved{color:#059669;font-size:12px;margin-top:6px;display:none}
        `;
        panelEl.appendChild(style);

        const $ = (id) => panelEl.querySelector('#' + id);
        const syncQualityRow = () => {
            panelEl.querySelector('#__rs_q_row').style.display =
                $('__rs_cfg_mode').value === 'quality' ? '' : 'none';
        };
        $('__rs_cfg_mode').value = cfg.mode === 'quality' ? 'quality' : 'bestsize';
        $('__rs_cfg_quality').value = cfg.encodeQuality;
        $('__rs_cfg_resize').value = cfg.resizeTarget;
        $('__rs_cfg_server_th').value = cfg.serverThreshold;
        syncQualityRow();
        $('__rs_cfg_mode').addEventListener('change', syncQualityRow);

        panelEl.querySelector('.__rs_cfg_close').addEventListener('click', closePanel);

        $('__rs_cfg_save').addEventListener('click', () => {
            const newCfg = {
                mode: $('__rs_cfg_mode').value === 'quality' ? 'quality' : 'bestsize',
                encodeQuality: Math.min(100, Math.max(1, Number($('__rs_cfg_quality').value) || 90)),
                resizeTarget: Math.min(16384, Math.max(0, Number($('__rs_cfg_resize').value) || 1920)),
                serverThreshold: Math.max(10240, Number($('__rs_cfg_server_th').value) || 1022976),
            };
            saveConfig(newCfg);
            const ok = applyCompressOverrides(); // 立即改写站点设置；Worker 层实时读配置
            const tip = panelEl.querySelector('.__rs_cfg_tip');
            tip.textContent = ok
                ? '✅ 已保存并生效，对新上传图片立即生效'
                : '⚠️ 已保存；站点设置暂未接管，将在页面就绪后自动生效，必要时刷新页面';
            tip.style.color = ok ? '#059669' : '#b45309';
        });

        $('__rs_cfg_reset').addEventListener('click', () => {
            saveConfig(Object.assign({}, DEFAULT_CFG));
            applyCompressOverrides();
            $('__rs_cfg_mode').value = DEFAULT_CFG.mode;
            $('__rs_cfg_quality').value = DEFAULT_CFG.encodeQuality;
            $('__rs_cfg_resize').value = DEFAULT_CFG.resizeTarget;
            $('__rs_cfg_server_th').value = DEFAULT_CFG.serverThreshold;
            syncQualityRow();
            const tip = panelEl.querySelector('.__rs_cfg_tip');
            tip.textContent = '✅ 已恢复默认（最优大小 / 阈值999KB / 缩放1920）';
            tip.style.color = '#059669';
        });
    }

    if (typeof GM_registerMenuCommand === 'function') {
        GM_registerMenuCommand('⚙️ 河畔脚本设置（最优大小 / 压缩等级）', openPanel);
    }

    /* ============================================================
     * 五、水印 hook（原逻辑，保持不变）
     * ============================================================ */

    // 方法1Hook ToDataURL对该网站无效，弃用
    const PageCanvas = pageWin.HTMLCanvasElement;
    const originalToDataURL = PageCanvas.prototype.toDataURL;

    PageCanvas.prototype.toDataURL = function (...args) {
        try {
            // 获取 canvas 上保存的数据
            // 我们用 __wmData 暂存要覆盖的数据
            if (this.__wmData) {
                const data = this.__wmData;
                console.log(data);
                if (data.username) data.username = "test";
                if (data.timestamp) data.timestamp = "2020-01-01";
            }
        } catch (e) {
            console.warn("[WM Hook] 修改水印数据失败", e);
        }

        // 调用原方法生成 Base64
        return originalToDataURL.apply(this, args);
    };

    // 拦截渲染函数调用，把数据挂到 canvas 上
    const originalGetContext = PageCanvas.prototype.getContext;
    PageCanvas.prototype.getContext = function (type, ...args) {
        const ctx = originalGetContext.apply(this, [type, ...args]);
        if (type === "2d") {
            // 给 fillText 方法加个 hook
            const originalFillText = ctx.fillText;
            ctx.fillText = function (text, x, y, maxWidth) {
                // 如果 text 是用户名或时间，替换
                console.log(text);
                if (text && (text.length > 0)) {
                    console.log(text);
                    if (text.match(/^\d{2}-\d{2}-\d{2}$/)) {
                        text = "11-45-14"; // 年月日
                    } else if (text == 'river-side.cc') {
                        // text = "river-side.cc"; // 暂不修改
                    } else if (text.match(/\d{5}/)) {
                        text = "114514"; // 用户ID,为数字，走下面else
                    } else {
                        if (text === pageWin.username || text.length < 30) text = "system"; // 用户名
                    }
                } else {
                    text = "114514"; // 用户ID
                }
                return originalFillText.call(this, ...[text, x, y, maxWidth]);
            };
        }
        return ctx;
    };

    console.log("[WM Hook] 已安装 canvas.toDataURL hook + 图片压缩控制（菜单可配置）");
})();