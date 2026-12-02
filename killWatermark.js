// ==UserScript==
// @name         Hook Render Watermark Canvas For New 河畔
// @namespace    http://tampermonkey.net/
// @version      2026.12.04
// @description  通过hook转base64的filltext修改页面水印内容；支持压缩等级/跳过/智能模式（自动规避服务端二次压缩）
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
    // smart 模式即为此设计：小图原图直传，大图压到守护线以内
    const DEFAULT_CFG = {
        mode: 'smart',       // smart=小于阈值原图直传/大图按参数压缩；skip=一律原图直传；quality=一律按参数压缩
        encodeQuality: 90,   // 对应 composer_media_optimization_image_encode_quality（1-100）
        resizeTarget: 1920,  // 宽度超过该像素值时缩放到该值；0 = 不干预缩放
        serverThreshold: 972800, // smart 模式直传阈值（字节，约 950KB，留出低于服务端约 1MB 触发线的余量）
    };

    function loadConfig() {
        let cfg = null;
        try { cfg = GM_getValue(CONFIG_KEY, null); } catch (e) {}
        if (!cfg) {
            try { cfg = JSON.parse(localStorage.getItem(CONFIG_KEY) || 'null'); } catch (e) {}
        }
        cfg = cfg || {};
        // 旧版配置迁移：旧默认一直是 skipCompress=true，无法判断是否用户主动选择，
        // 统一迁移到新默认 smart；曾主动关闭压缩（false）的迁移为 quality
        if (!cfg.mode && typeof cfg.skipCompress === 'boolean') {
            cfg.mode = cfg.skipCompress ? 'smart' : 'quality';
        }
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
    const HUGE = 2147483647; // 2^31-1，用于让阈值判断形同虚设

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

        const q = Number(cfg.encodeQuality);
        const qualityOk = Number.isFinite(q) && q >= 1 && q <= 100;
        const rt = Number(cfg.resizeTarget);
        const resizeOk = Number.isFinite(rt) && rt > 0;

        if (cfg.mode === 'skip') {
            // 跳过压缩：关闭优化与转换，阈值抬到天文数字，任何图都不满足优化条件
            lockSetting(settings, 'composer_media_optimization_image_enabled', false);
            lockSetting(settings, 'composer_media_optimization_image_convert_enabled', false);
            lockSetting(settings, 'composer_media_optimization_image_bytes_optimization_threshold', HUGE);
            lockSetting(settings, 'composer_media_optimization_gif_conversion_threshold', HUGE);
            lockSetting(settings, 'composer_media_optimization_image_resize_dimensions_threshold', HUGE);
            lockSetting(settings, 'composer_media_optimization_image_resize_width_target', HUGE);
            return true;
        }

        // smart / quality 模式：优化管线保持开启，按各自参数锁定
        lockSetting(settings, 'composer_media_optimization_image_enabled', true);
        lockSetting(settings, 'composer_media_optimization_image_convert_enabled', true);

        // smart 模式下体积阈值由 Worker 拦截层按文件大小动态决定，这里先锁到正常默认
        lockSetting(settings, 'composer_media_optimization_image_bytes_optimization_threshold', 524288);
        lockSetting(settings, 'composer_media_optimization_gif_conversion_threshold', 512000);

        if (resizeOk) {
            lockSetting(settings, 'composer_media_optimization_image_resize_dimensions_threshold', rt);
            lockSetting(settings, 'composer_media_optimization_image_resize_width_target', rt);
        }
        if (qualityOk) {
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
     * 三、压缩控制层 2：Worker postMessage 拦截（鲁棒层）
     *     即使站点改了设置读取代码 / 改了设置名，只要
     *     “主线程向压缩 Worker 发 convert 消息”这个结构不变，
     *     本层仍能改写 encode_quality 或直接跳过压缩。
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
                    const size = (data.file && data.file.byteLength) || data.originalFileSize || 0;
                    const smallEnough = size > 0 && size <= cfg.serverThreshold;

                    if (cfg.mode === 'skip' || (cfg.mode === 'smart' && smallEnough)) {
                        // 伪造 skipped 回执：主线程会保留原文件继续上传
                        setTimeout(() => {
                            try {
                                worker.dispatchEvent(new MessageEvent('message', {
                                    data: { type: 'skipped', fileId: data.fileId, fileName: data.fileName || '' },
                                }));
                            } catch (e) {}
                        }, 0);
                        return;
                    }

                    // quality 模式或 smart 模式下的大图：按用户参数压缩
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

    /* 兜底压缩器：不依赖站点任何代码结构，纯 canvas 实现。
     * 用于 quality/smart 大图场景：万一站点后续改版导致 worker 路径失效，
     * 在 File 对象进入上传流程前先做一轮可控压缩。 */
    function canvasCompress(file, maxDim, quality) {
        return new Promise((resolve) => {
            try {
                if (!/^image\/(jpeg|png|webp)$/i.test(file.type)) return resolve(file);
                const img = new Image();
                const url = URL.createObjectURL(file);
                img.onload = () => {
                    try {
                        URL.revokeObjectURL(url);
                        const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
                        if (scale >= 1) return resolve(file); // 尺寸不超就不用走 canvas
                        const c = document.createElement('canvas');
                        c.width = Math.round(img.naturalWidth * scale);
                        c.height = Math.round(img.naturalHeight * scale);
                        const ctx = c.getContext('2d');
                        ctx.drawImage(img, 0, 0, c.width, c.height);
                        c.toBlob((blob) => {
                            if (blob && blob.size < file.size) {
                                resolve(new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' }));
                            } else {
                                resolve(file);
                            }
                        }, 'image/jpeg', quality / 100);
                    } catch (e) { resolve(file); }
                };
                img.onerror = () => { URL.revokeObjectURL(url); resolve(file); };
                img.src = url;
            } catch (e) { resolve(file); }
        });
    }

    // 拦截 composer 文件选择入口，为 worker 失效场景提供最后兜底
    function installFileInputFallback() {
        const hookChange = (input) => {
            if (!input || input.__rsHooked) return;
            try { input.__rsHooked = true; } catch (e) { return; }
            input.addEventListener('change', async () => {
                const cfg = loadConfig();
                if (cfg.mode === 'skip') return;
                const files = input.files;
                if (!files || !files.length) return;
                const dt = new DataTransfer();
                let changed = false;
                for (const f of files) {
                    if (cfg.mode === 'smart' && f.size <= cfg.serverThreshold) { dt.items.add(f); continue; }
                    const out = await canvasCompress(f, cfg.resizeTarget || 1920, cfg.encodeQuality || 90);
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
                    <option value="smart">智能（推荐）：小图原图直传，大图压到服务端阈值内</option>
                    <option value="skip">跳过：一律原图直传（大图会被服务端强压）</option>
                    <option value="quality">自定义：所有图片按下方参数压缩</option>
                </select>
            </div>
            <div class="__rs_cfg_row __rs_cfg_col">
                <span>图片编码质量 encode_quality（1-100）</span>
                <input type="number" id="__rs_cfg_quality" min="1" max="100" step="1">
            </div>
            <div class="__rs_cfg_row __rs_cfg_col">
                <span>缩放目标宽度 resize_target（像素，超过才缩放，0=默认1920）</span>
                <input type="number" id="__rs_cfg_resize" min="0" max="16384" step="1">
            </div>
            <div class="__rs_cfg_row __rs_cfg_col">
                <span>智能模式直传阈值（字节，默认约950KB，低于服务端触发线）</span>
                <input type="number" id="__rs_cfg_server_th" min="10240" step="10240">
            </div>
            <div class="__rs_cfg_btns">
                <button id="__rs_cfg_save">保存并立即生效</button>
                <button id="__rs_cfg_reset">恢复默认</button>
            </div>
            <div class="__rs_cfg_tip">实测服务端会对超约1MB的上传图强制减半重压缩；智能模式自动规避。设置对新上传图片立即生效，无需刷新页面。</div>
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
        $('__rs_cfg_mode').value = cfg.mode;
        $('__rs_cfg_quality').value = cfg.encodeQuality;
        $('__rs_cfg_resize').value = cfg.resizeTarget;
        $('__rs_cfg_server_th').value = cfg.serverThreshold;

        panelEl.querySelector('.__rs_cfg_close').addEventListener('click', closePanel);

        $('__rs_cfg_save').addEventListener('click', () => {
            const newCfg = {
                mode: ['smart', 'skip', 'quality'].includes($('__rs_cfg_mode').value) ? $('__rs_cfg_mode').value : 'smart',
                encodeQuality: Math.min(100, Math.max(1, Number($('__rs_cfg_quality').value) || 90)),
                resizeTarget: Math.min(16384, Math.max(0, Number($('__rs_cfg_resize').value) || 1920)),
                serverThreshold: Math.max(10240, Number($('__rs_cfg_server_th').value) || 972800),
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
            const tip = panelEl.querySelector('.__rs_cfg_tip');
            tip.textContent = '✅ 已恢复默认（智能模式 / 质量90 / 缩放1920 / 阈值950KB）';
            tip.style.color = '#059669';
        });
    }

    if (typeof GM_registerMenuCommand === 'function') {
        GM_registerMenuCommand('⚙️ 河畔脚本设置（压缩等级 / 跳过压缩）', openPanel);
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