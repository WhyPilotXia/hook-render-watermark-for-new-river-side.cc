// ==UserScript==
// @name         Hook Render Watermark Canvas For New 河畔
// @namespace    http://tampermonkey.net/
// @version      2026.12.03
// @description  通过hook转base64的filltext修改页面水印内容；支持自定义图片压缩等级（encode_quality）及跳过压缩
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
    const DEFAULT_CFG = {
        skipCompress: true,  // true = 完全跳过压缩，上传原图（默认跳过）
        encodeQuality: 100,   // 对应 composer_media_optimization_image_encode_quality（1-100）
        resizeTarget: 16384,     // 宽/高超过该像素值时缩放到该值；0 = 不干预缩放
    };

    function loadConfig() {
        let cfg = null;
        try { cfg = GM_getValue(CONFIG_KEY, null); } catch (e) {}
        if (!cfg) {
            try { cfg = JSON.parse(localStorage.getItem(CONFIG_KEY) || 'null'); } catch (e) {}
        }
        return Object.assign({}, DEFAULT_CFG, cfg || {});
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

        // 开关类：跳过压缩时直接关闭优化与格式转换
        lockSetting(settings, 'composer_media_optimization_image_enabled', !cfg.skipCompress);
        lockSetting(settings, 'composer_media_optimization_image_convert_enabled', !cfg.skipCompress);

        // 阈值类：跳过压缩时把体积阈值抬到天文数字，任何图片都达不到“需要优化”的条件
        lockSetting(settings, 'composer_media_optimization_image_bytes_optimization_threshold',
            cfg.skipCompress ? HUGE : 524288);
        lockSetting(settings, 'composer_media_optimization_gif_conversion_threshold',
            cfg.skipCompress ? HUGE : 512000);

        // 缩放类：跳过压缩时不缩放；正常模式按用户设置的目标宽度
        const rt = Number(cfg.resizeTarget);
        const resizeOk = Number.isFinite(rt) && rt > 0;
        if (cfg.skipCompress) {
            lockSetting(settings, 'composer_media_optimization_image_resize_dimensions_threshold', HUGE);
            lockSetting(settings, 'composer_media_optimization_image_resize_width_target', HUGE);
        } else if (resizeOk) {
            lockSetting(settings, 'composer_media_optimization_image_resize_dimensions_threshold', rt);
            lockSetting(settings, 'composer_media_optimization_image_resize_width_target', rt);
        }

        // 质量类：encode_quality 为 0 时站点会回退读 image_quality，两个一起锁
        if (!cfg.skipCompress && qualityOk) {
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

                if (isConvertMsg && cfg.skipCompress) {
                    // 模拟 worker 返回 error：主线程会放弃优化，改用原文件继续上传
                    setTimeout(() => {
                        try {
                            worker.dispatchEvent(new MessageEvent('message', {
                                data: { type: 'error', fileId: data.fileId, fileName: data.fileName || '' },
                            }));
                        } catch (e) {}
                    }, 0);
                    return; // 不把消息转发给真正的压缩 Worker
                }

                if (isConvertMsg) {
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
            <label class="__rs_cfg_row">
                <input type="checkbox" id="__rs_cfg_skip">
                <span>跳过压缩（上传原图，不做任何优化）</span>
            </label>
            <div class="__rs_cfg_row __rs_cfg_col">
                <span>图片编码质量 encode_quality（1-100）</span>
                <input type="number" id="__rs_cfg_quality" min="1" max="100" step="1">
            </div>
            <div class="__rs_cfg_row __rs_cfg_col">
                <span>缩放目标宽度 resize_target（像素，超过才缩放，0=默认）</span>
                <input type="number" id="__rs_cfg_resize" min="0" max="16384" step="1">
            </div>
            <div class="__rs_cfg_btns">
                <button id="__rs_cfg_save">保存并立即生效</button>
                <button id="__rs_cfg_reset">恢复默认</button>
            </div>
            <div class="__rs_cfg_tip">压缩设置对新上传的图片立即生效，无需刷新页面</div>
        `;
        document.body.appendChild(panelEl);

        const style = document.createElement('style');
        style.textContent = `
            #__rs_cfg_panel{position:fixed;top:60px;right:20px;z-index:2147483646;width:280px;
                background:#fff;border:1px solid #d0d5dd;border-radius:10px;padding:14px;
                font:13px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#1f2937;
                box-shadow:0 8px 24px rgba(0,0,0,.18)}
            #__rs_cfg_panel .__rs_cfg_title{font-weight:600;font-size:14px;margin-bottom:10px;
                display:flex;justify-content:space-between;align-items:center}
            #__rs_cfg_panel .__rs_cfg_close{cursor:pointer;color:#9ca3af;font-size:18px;padding:0 4px}
            #__rs_cfg_panel .__rs_cfg_close:hover{color:#111}
            #__rs_cfg_panel .__rs_cfg_row{display:flex;align-items:center;gap:6px;margin:8px 0}
            #__rs_cfg_panel .__rs_cfg_col{flex-direction:column;align-items:stretch;gap:4px;color:#4b5563}
            #__rs_cfg_panel input[type=number]{border:1px solid #d0d5dd;border-radius:6px;padding:4px 8px;font-size:13px}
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
        $('__rs_cfg_skip').checked = !!cfg.skipCompress;
        $('__rs_cfg_quality').value = cfg.encodeQuality;
        $('__rs_cfg_resize').value = cfg.resizeTarget;

        panelEl.querySelector('.__rs_cfg_close').addEventListener('click', closePanel);

        $('__rs_cfg_save').addEventListener('click', () => {
            const newCfg = {
                skipCompress: $('__rs_cfg_skip').checked,
                encodeQuality: Math.min(100, Math.max(1, Number($('__rs_cfg_quality').value) || 90)),
                resizeTarget: Math.min(16384, Math.max(0, Number($('__rs_cfg_resize').value) || 0)),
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
            $('__rs_cfg_skip').checked = DEFAULT_CFG.skipCompress;
            $('__rs_cfg_quality').value = DEFAULT_CFG.encodeQuality;
            $('__rs_cfg_resize').value = DEFAULT_CFG.resizeTarget;
            const tip = panelEl.querySelector('.__rs_cfg_tip');
            tip.textContent = '✅ 已恢复默认（质量 90 / 缩放 1920 / 不跳过压缩）';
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