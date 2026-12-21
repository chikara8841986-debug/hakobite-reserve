import { useState, useEffect } from "react";
import { BrowserRouter, Routes, Route, Link, useNavigate } from "react-router-dom";
import { Analytics } from "@vercel/analytics/react";

// ============================================================
// 運賃設定
// ============================================================
const FARE = {
  baseFare: 800, meterFare: 100,
  // 実際の運賃は「275mごと100円」＋信号待ち等による時間加算を含む時間距離併用制。
  // ここでは時間加算分をおおよそ織り込むため、意図的に265m刻みで計算している。
  // 275mに"修正"しないこと（2026-07-20 代表確認済みの仕様）。
  meterDistance: 0.265,
  pickupFee: 100,
  welfareFee: 1000, careFee: 500,
  waitingFeePer110Sec: 100,
  // 車いすレンタル代は廃止（代表判断 2026-11-24。ホームページでも「レンタル料は無料」）
};
function calculateFare(distKm, opts = {}) {
  if (distKm <= 0) return null;
  const { needsCare = false, roundTrip = false, waitingMinutes = 0 } = opts;
  const increments = Math.ceil(distKm / FARE.meterDistance);
  const meterIncrementFare = increments * FARE.meterFare;
  const tripMultiplier = roundTrip ? 2 : 1;
  const baseFare = FARE.baseFare * tripMultiplier;
  const meterFare = meterIncrementFare * tripMultiplier;
  const pickupFee = FARE.pickupFee;
  const cf = needsCare ? FARE.careFee : 0;
  const waitingFee = waitingMinutes > 0 ? Math.floor((waitingMinutes * 60) / 110) * FARE.waitingFeePer110Sec : 0;
  const total = baseFare + meterFare + pickupFee + FARE.welfareFee + cf + waitingFee;
  return {
    baseFare, meterFare, increments, roundTrip,
    pickupFee, welfareFee: FARE.welfareFee, careFee: cf,
    waitingFee, waitingMinutes,
    total
  };
}
const fmt = n => n.toLocaleString();
const PRICE_HANDOFF_KEY = "hakobite_price_to_reserve_v1";
const WAITING_MINUTE_OPTIONS = Array.from({ length: 25 }, (_, i) => i * 5); // 0,5,...,120

// 空き判定：「予約の開始30分前（移動の時間）〜終了」が「カレンダーの予定〜その終了30分後（余白）」と
// 重なったら予約不可。つまり予定が終わってから1時間は予約できない。
// サーバー（api/index.py の _is_window_busy）と同じルール。ずれると〇なのに送信で断られるので、変えるときは両方そろえる。
// 夜の枠：カレンダーの下のボタンで、18時以降（開始23時まで）も選べるようにする
const DAY_END_HOUR = 18;
const LATE_END_HOUR = 23;
// ホームページ（hakobite-marugame.com）の料金ページと同じ言い方にそろえる
const NIGHT_FEE_NOTE = "※午後6時以降のご利用は時間外割増として＋1,000円がかかります";
function isNightStart(iso) {
  if (!iso) return false;
  const d = new Date(iso);
  return d.getHours() * 60 + d.getMinutes() >= DAY_END_HOUR * 60;
}

const TRAVEL_BUFFER_MIN = 30;   // サーバーの TRAVEL_BUFFER_BEFORE_MIN
const AFTER_MARGIN_MIN = 30;    // サーバーの POST_BOOKING_MARGIN_MIN
const MIN_BOOKING_MIN = 30;  // いちばん短い所要時間（〇×や開始時刻の可否はこの長さで判定する）
function isRangeBusy(busy, startMs, minutes) {
  const ws = startMs - TRAVEL_BUFFER_MIN * 60000;
  const we = startMs + minutes * 60000;
  // busy の start/end は読み込んだときに数値（ミリ秒）にしてある（予定が増えても描画を遅くしないため）
  return busy.some(b => ws < b.end + AFTER_MARGIN_MIN * 60000 && we > b.start);
}

// ============================================================
// 移動時間計算ユーティリティ
// ============================================================
const timeToMinutes = (timeStr) => {
  const [h, m] = timeStr.split(":").map(Number);
  return h * 60 + m;
};
const minutesToTime = (mins) => {
  let total = ((mins % 1440) + 1440) % 1440;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${h.toString().padStart(2, "0")}:${m.toString().padStart(2, "0")}`;
};
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const formatDuration = (mins) => {
  const h = Math.floor(mins / 60), m = mins % 60;
  if (h === 0) return `${m}分`;
  if (m === 0) return `${h}時間`;
  return `${h}時間${m}分`;
};
function computeDefaultSearchStart() {
  const now = new Date();
  const hour = now.getHours();
  const d = new Date(now); d.setHours(0, 0, 0, 0);
  if (hour >= 18 || hour < 8) {
    if (hour >= 18) d.setDate(d.getDate() + 1);
    return { date: d, hour: 9 };
  }
  return { date: d, hour: Math.min(Math.max(hour + 1, 8), 18) };
}
function getInitialReserveStep() {
  try {
    return new URLSearchParams(window.location.search).get("mode") === "search" ? "search" : "slots";
  } catch {
    return "slots";
  }
}
const SEARCH_HOUR_OPTIONS = Array.from({ length: 11 }, (_, i) => String(i + 8).padStart(2, "0"));
const SEARCH_MINUTE_OPTIONS = Array.from({ length: 12 }, (_, i) => String(i * 5).padStart(2, "0"));

// ============================================================
// カラー
// ============================================================
const C = {
  green: "#5b8c3e", greenLight: "#6fa34a", greenBg: "#eef5e6",
  orange: "#e88634", orangeBg: "#fef5eb",
  cream: "#faf7f2", white: "#fff",
  border: "#e5ddd2", borderLight: "#f0ebe3",
  text: "#3d3529", textMid: "#6b5e4f", textLight: "#8a7d6e",
  red: "#c0392b", redBg: "#fdecea",
  purple: "#7b5ea7", purpleBg: "#f3eff8",
  pink: "#e0004e", pinkBg: "#fff0f5", pinkLight: "#fce4ec",
  blue: "#1a6bcc", blueBg: "#e8f1fd"
};

// ============================================================
// グローバルCSS
// ============================================================
const GlobalStyle = () => (
  <style>{`
    *,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
    html{-webkit-text-size-adjust:100%;text-size-adjust:100%;touch-action:manipulation}
    body{background:${C.cream};color:${C.text};font-family:'Noto Sans JP','Hiragino Sans','Yu Gothic',sans-serif;overflow-x:hidden;width:100%;max-width:100vw;font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased}
    input,select,textarea,button{font-family:inherit;font-size:16px}
    @keyframes fadeIn{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}
    @keyframes slideUp{from{opacity:0;transform:translateY(20px)}to{opacity:1;transform:translateY(0)}}
    @keyframes spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}
    input::placeholder,textarea::placeholder{color:#b5a99a}
    a{color:inherit}

    /* キーボード操作のフォーカスリング（PCで効く / スマホタップでは出ない） */
    button:focus-visible,a:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline:2px solid ${C.green};outline-offset:2px;border-radius:6px}

    /* ===== ヘッダー（ロゴマーク＋会社名） ===== */
    .app-header-inner{position:relative;z-index:1;display:flex;align-items:center;justify-content:center;gap:10px}
    .app-header-logo{flex:none;display:block;width:44px;height:44px;border-radius:11px;object-fit:cover;background:#fff;border:2px solid rgba(255,255,255,0.9);box-shadow:0 2px 6px rgba(0,0,0,0.18)}
    .app-header-title{margin:0;min-width:0;font-size:clamp(16px,5.4vw,24px);line-height:1.25;font-weight:900;color:#fff;letter-spacing:0.05em;text-shadow:0 1px 2px rgba(0,0,0,0.22);text-align:left}
    .app-header-title span{white-space:nowrap}
    @media(min-width:768px){.app-header-logo{width:52px;height:52px;border-radius:13px}.app-header-title{font-size:26px}.app-header-inner{gap:14px}}
    @media(min-width:1024px){.app-header-logo{width:60px;height:60px;border-radius:15px}.app-header-title{font-size:31px}.app-header-inner{gap:16px}}

    /* ===== カレンダー ===== */
    /* 色はホームページ（hakobite-marugame.com）に合わせる：薄い緑の線・薄い緑の日付行・ベージュの年月・濃いめの緑の毎時線 */
    :root{--cal-line:#d8e8dd;--cal-frame:#9fc9ae;--cal-hour:#5e9e77;--cal-head:#eef8f1;--cal-side:#f7fbf6;--cal-month:#fff7ef;--cal-green:#1f8a4c;--cal-today-col:#eef8f1;--cal-text:#1f2d26;--cal-muted:#65756d}
    /* 表の角を丸くする枠。外側に影で線を引くので、表の大きさや位置は変わらない */
    .resv-calendar-frame{border-radius:10px;overflow:hidden;overflow:clip;background:#fff;box-shadow:0 0 0 1.5px var(--cal-frame)}
    .resv-calendar-table{border-style:hidden}
    /* 行の高さ：指で押すスマホ・タブレットは30px、マウスのパソコンは22px（8〜18時が1画面に収まる詰まった表に） */
    .resv-calendar-table{--row:30px}
    @media(hover:hover) and (pointer:fine){.resv-calendar-table{--row:22px}}
    .resv-calendar-table tbody td{height:var(--row);padding:0;line-height:1}
    .resv-slot-btn{display:block;background:transparent;border:none;width:100%;height:var(--row);min-height:0;padding:0;cursor:pointer;font-size:15px;line-height:1;font-weight:900;color:#e0004e;text-shadow:0 0 1px #e0004e;transition:background 0.12s ease, transform 0.06s ease}
    .resv-slot-btn:active{transform:scale(0.95)}
    @media(hover:hover){.resv-slot-btn:hover{background:#fff0f4}}
    .resv-today-col{background:var(--cal-today-col) !important}
    .resv-today-header{background:var(--cal-green) !important;color:#fff !important;position:relative}
    /* 「今日」の札は列に余裕があるときだけ（スマホの細い列では日付に重なるので、緑の色だけで示す） */
    @media(min-width:500px){.resv-today-header::after{content:"今日";position:absolute;top:1px;right:2px;font-size:8px;font-weight:800;background:#fff;color:var(--cal-green);padding:1px 3px;border-radius:99px;line-height:1}}

    /* 日付ヘッダーをスクロール時も画面上端に固定（縦スクロール対応） */
    .resv-calendar-table thead th{position:sticky;z-index:5;box-shadow:0 1px 0 var(--cal-line)}
    .resv-calendar-table thead tr:first-child th{top:0;height:20px}
    .resv-calendar-table thead tr:nth-child(2) th{top:20px}
    /* 日付の行の上下を太い線（2px・薄い緑）に（スマホ・パソコン共通）：画面上端に固定したときも一緒に動くよう、セルの内側の影で描く（もとの細い線は消す） */
    .resv-calendar-table thead tr:first-child th{box-shadow:none}
    .resv-calendar-table thead tr:nth-child(2) th{border-top-style:hidden !important;border-bottom-style:hidden !important;box-shadow:inset 0 2px 0 var(--cal-frame),inset 0 -2px 0 var(--cal-frame)}

    /* カレンダーの文字の大きさ（スマホの大きさが基準。パソコン幅では下でひと回り大きくする） */
    .resv-cal-page{max-width:480px;margin:0 auto;padding:0 0 30px;overflow:hidden}
    .resv-col-time{width:38px}
    .resv-time{font-size:11px;font-weight:700}
    .resv-time-head{font-size:10px}
    .resv-month{font-size:11px;line-height:20px}
    .resv-date-num{font-size:13px}
    .resv-date-dow{font-size:9px}
    .resv-x{font-size:12px}
    /* 右端の時刻はパソコン幅だけ（スマホでは出さない） */
    .resv-time-r{display:none}
    /* 1時間ごと（毎時ちょうど）の横線を太く・濃いめの緑に（スマホ・パソコン共通）。一番上の8:00は見出しのすぐ下なので除く */
    .resv-calendar-table tbody tr.resv-hour-row:not(:first-child) > td{border-top:2px solid var(--cal-hour) !important}

    /* ===== 「×」セルの理由色分け ===== */
    .resv-past-cell{background:#f4f2ec !important;color:#c9c1b2 !important}
    .resv-busy-cell{background:#fff !important;color:#ef4444 !important}

    /* ===== スティッキーフッター（フォーム送信ボタン）===== */
    .resv-sticky-footer{position:sticky;bottom:0;left:0;right:0;background:linear-gradient(180deg,rgba(250,247,240,0) 0,${C.cream} 22%);padding:10px 0 calc(env(safe-area-inset-bottom,0px) + 8px);margin-top:8px;z-index:5}
    @media(min-width:900px){.resv-sticky-footer{position:static;background:transparent;padding:0;margin-top:14px}}

    /* PC幅でカレンダーをやや広く */
    @media(min-width:768px){
      .resv-calendar-wrap{max-width:720px;margin:0 auto}
      .resv-calendar-table{font-size:13px}
    }
    /* パソコン幅（1024px以上）：920px幅・行は33px（セルが横に長くなりすぎない釣り合い）、大きな文字、時刻を左右両方に */
    @media(min-width:1024px){
      /* overflow:hidden のままだと日付の行の「画面上端に固定」が効かないため、パソコン幅では外す（横にはみ出すものはない幅） */
      .resv-cal-page{max-width:920px;overflow:visible}
      .resv-calendar-wrap{max-width:none}
      .resv-calendar-table{--row:33px}
      .resv-col-time{width:70px}
      .resv-time-r{display:table-cell}
      col.resv-time-r{display:table-column}
      .resv-time{font-size:16px;font-weight:800}
      .resv-time-half{font-weight:400}
      .resv-time-head{font-size:13px}
      .resv-month{font-size:16px;line-height:28px}
      .resv-calendar-table thead tr:first-child th{height:28px}
      .resv-calendar-table thead tr:nth-child(2) th{top:28px}
      .resv-date-num{font-size:22px}
      .resv-date-dow{font-size:14px}
      .resv-today-header::after{font-size:10px}
      .resv-slot-btn{font-size:26px}
      .resv-x{font-size:22px}
      /* 表のまわりを太い線（2px・薄い緑）で囲み、角を大きめに丸く */
      .resv-calendar-frame{border-radius:14px;box-shadow:0 0 0 2px var(--cal-frame)}
      .resv-steps{display:flex;flex-wrap:wrap;gap:2px 28px}
      .resv-steps br{display:none}
      .resv-week-btn{font-size:14px !important;padding:9px 20px !important}
      .resv-legend{font-size:12px !important}
      .resv-night-small{font-size:13px !important}
    }
  `}</style>
);

// ============================================================
// 共通スタイル
// ============================================================
const inp = { width: "100%", padding: "11px 12px", background: C.cream, border: `1px solid ${C.border}`, borderRadius: 8, color: C.text, fontSize: 16, outline: "none", boxSizing: "border-box" };
const card = { background: C.white, border: `1px solid ${C.border}`, borderRadius: 12, padding: "20px 16px", marginBottom: 14, boxShadow: "0 2px 6px rgba(107,94,79,0.05)" };
const bGreen = { width: "100%", padding: 14, border: "none", borderRadius: 10, background: `linear-gradient(135deg,${C.green},${C.greenLight})`, color: "#fff", fontSize: 15, fontWeight: 700, cursor: "pointer", boxShadow: "0 3px 12px rgba(91,140,62,0.25)" };
const bOrange = { ...bGreen, background: `linear-gradient(135deg,${C.orange},#f5a623)`, boxShadow: "0 3px 12px rgba(232,134,52,0.25)" };

// ============================================================
// 共通コンポーネント
// ============================================================
function Header() {
  return (
    <header style={{ background: `linear-gradient(135deg,${C.green},${C.greenLight})`, padding: "10px 12px", textAlign: "center", position: "relative", overflow: "hidden" }}>
      <div style={{ position: "absolute", inset: 0, background: "url(\"data:image/svg+xml,%3Csvg width='60' height='60' viewBox='0 0 60 60' xmlns='http://www.w3.org/2000/svg'%3E%3Cg fill='none'%3E%3Cg fill='%23fff' fill-opacity='0.06'%3E%3Cpath d='M36 34v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zm0-30V0h-2v4h-4v2h4v4h2V6h4V4h-4zM6 34v-4H4v4H0v2h4v4h2v-4h4v-2H6zM6 4V0H4v4H0v2h4v4h2V6h4V4H6z'/%3E%3C/g%3E%3C/g%3E%3C/svg%3E\")", opacity: 0.5 }} />
      {/* ロゴマーク（ホームページのヘッダーと同じ、2人でおばあちゃんを運ぶ絵）＋会社名 */}
      <div className="app-header-inner">
        <img className="app-header-logo" src="/logo-mark.jpg" alt="" width={192} height={192} decoding="async" />
        <h1 className="app-header-title">
          {/* 狭い画面では「ハコビテ」と「ふじ介護タクシー」の間でだけ折り返す */}
          <span>ハコビテ</span>　<span>ふじ介護タクシー</span>
        </h1>
      </div>
    </header>
  );
}
function ST({ icon, title }) {
  return <div style={{ fontSize: 13, fontWeight: 700, color: C.green, marginBottom: 14, display: "flex", alignItems: "center", gap: 6 }}><span style={{ width: 22, height: 22, borderRadius: 5, background: C.greenBg, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12 }}>{icon}</span>{title}</div>;
}
function FF({ label, required: r, children, error }) {
  return (
    <div data-error={error ? "true" : undefined} style={{ marginBottom: 12, scrollMarginTop: 80 }}>
      <label style={{ display: "block", fontSize: 13, fontWeight: 600, color: error ? C.red : C.textMid, marginBottom: 4 }}>
        {label}
        {r && <span style={{ color: "#fff", background: C.red, fontSize: 10, fontWeight: 800, marginLeft: 6, padding: "1px 6px", borderRadius: 99 }}>必須</span>}
      </label>
      {children}
      {error && <div style={{ fontSize: 11, color: C.red, marginTop: 3 }}>⚠ {error}</div>}
    </div>
  );
}
function Toggle({ active, onToggle, icon, label, sub, color, abg }) {
  return (
    <div onClick={onToggle} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "11px 12px", marginBottom: 8, background: active ? abg : C.cream, border: `1px solid ${active ? color + "50" : C.borderLight}`, borderRadius: 8, cursor: "pointer", userSelect: "none" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}><span style={{ fontSize: 16 }}>{icon}</span><div><div style={{ fontSize: 13, fontWeight: 600, color: C.text }}>{label}</div><div style={{ fontSize: 11, color: C.textLight }}>{sub}</div></div></div>
      <div style={{ width: 40, height: 22, borderRadius: 11, background: active ? color : "#d1cbc2", position: "relative", transition: "background 0.3s", flexShrink: 0 }}><div style={{ width: 18, height: 18, borderRadius: "50%", background: "#fff", position: "absolute", top: 2, left: active ? 20 : 2, transition: "left 0.3s", boxShadow: "0 1px 3px rgba(0,0,0,0.2)" }} /></div>
    </div>
  );
}
function BR({ label, value, bg, color, note }) {
  return <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "8px 10px", marginBottom: 4, background: bg, borderRadius: 7, borderLeft: `3px solid ${color}` }}><div><span style={{ fontSize: 12, color: C.text }}>{label}</span>{note && <span style={{ fontSize: 10, color: C.textLight, marginLeft: 4 }}>({note})</span>}</div><span style={{ fontSize: 14, fontWeight: 700, color }}>¥{fmt(value)}</span></div>;
}
function RG({ options, value, onChange }) {
  return <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>{options.map(o => { const v = typeof o === "string" ? o : o.value, l = typeof o === "string" ? o : o.label, a = value === v; return <label key={v} onClick={() => onChange(v)} style={{ display: "flex", alignItems: "center", gap: 8, padding: "9px 10px", borderRadius: 7, cursor: "pointer", background: a ? C.greenBg : C.cream, border: `1.5px solid ${a ? C.green : C.borderLight}` }}><div style={{ width: 16, height: 16, borderRadius: "50%", border: `2px solid ${a ? C.green : "#ccc"}`, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>{a && <div style={{ width: 8, height: 8, borderRadius: "50%", background: C.green }} />}</div><span style={{ fontSize: 13, color: a ? C.green : C.textMid, fontWeight: a ? 600 : 400 }}>{l}</span></label>; })}</div>;
}
function Footer() {
  return <div style={{ marginTop: 24, textAlign: "center", fontSize: 11, color: C.textMid, lineHeight: 1.9, paddingBottom: 16 }}><div>香川県内限定サービス</div><div style={{ fontSize: 10, color: C.textLight }}>ハコビテ — 移動と暮らしを、支える</div></div>;
}
function PriceLink() {
  return <a href="https://hakobite-reserve.vercel.app/price" style={{ textDecoration: "none", display: "block" }}><div style={{ ...card, marginBottom: 0, padding: "14px 16px", display: "flex", alignItems: "center", gap: 10, borderLeft: `4px solid ${C.green}`, cursor: "pointer" }}><span style={{ fontSize: 20 }}>🧮</span><div><div style={{ fontSize: 13, fontWeight: 700, color: C.green }}>料金の試算はこちら →</div><div style={{ fontSize: 10, color: C.textLight, marginTop: 1 }}>距離とオプションから概算料金を確認</div></div></div></a>;
}

// ============================================================
// 確認行ラベルコンポーネント
// ============================================================
function ConfirmRow({ label, value, highlight }) {
  return (
    <div style={{ display: "flex", gap: 8, padding: "8px 0", borderBottom: `1px solid ${C.borderLight}` }}>
      <div style={{ fontSize: 11, color: C.textLight, minWidth: 120, flexShrink: 0, paddingTop: 1 }}>{label}</div>
      <div style={{ fontSize: 13, fontWeight: highlight ? 700 : 400, color: highlight ? C.green : C.text, flex: 1 }}>{value || "—"}</div>
    </div>
  );
}

// ============================================================
// 1. トップメニュー
// ============================================================
function Home() {
  return (
    <div style={{ maxWidth: 480, margin: "0 auto", padding: "28px 14px", textAlign: "center" }}>
      <h2 style={{ color: C.green, marginBottom: 6, fontSize: 18 }}>🚕 ようこそ</h2>
      <p style={{ color: C.textMid, fontSize: 12, marginBottom: 24 }}>ご利用になるサービスをお選びください</p>
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <Link to="/price" style={{ textDecoration: "none" }}>
          <div style={{ ...card, marginBottom: 0, padding: "18px 16px", display: "flex", alignItems: "center", gap: 14, borderLeft: `4px solid ${C.green}` }}>
            <span style={{ fontSize: 28 }}>🧮</span>
            <div style={{ textAlign: "left" }}><div style={{ fontSize: 15, fontWeight: 700, color: C.green }}>料金を試算する</div><div style={{ fontSize: 11, color: C.textLight, marginTop: 2 }}>距離とオプションから概算料金を計算</div></div>
          </div>
        </Link>
        <Link to="/reserve" style={{ textDecoration: "none" }}>
          <div style={{ ...card, marginBottom: 0, padding: "18px 16px", display: "flex", alignItems: "center", gap: 14, borderLeft: `4px solid ${C.orange}`, background: `linear-gradient(135deg,${C.orangeBg},#fff8f0)` }}>
            <span style={{ fontSize: 28 }}>📅</span>
            <div style={{ textAlign: "left" }}><div style={{ fontSize: 15, fontWeight: 700, color: C.orange }}>今すぐ予約する</div><div style={{ fontSize: 11, color: C.textLight, marginTop: 2 }}>空き状況を確認してそのまま予約</div></div>
          </div>
        </Link>
      </div>
      <Footer />
    </div>
  );
}

// ============================================================
// 2. 料金試算
// ============================================================
function PriceCalculator() {
  const navigate = useNavigate();
  const [km, setKm] = useState("");
  const [care, setCare] = useState(false);
  const [roundTrip, setRoundTrip] = useState(false);
  const [waitingMinutes, setWaitingMinutes] = useState("0");
  const [res, setRes] = useState(null);
  const [calcError, setCalcError] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  // 距離・オプションのいずれかが変わったら、古い金額の誤読を防ぐため前回結果を消す
  useEffect(() => {
    setRes(null);
    setCalcError("");
  }, [km, care, roundTrip, waitingMinutes]);

  const calc = () => {
    const d = parseFloat(km);
    if (!(d > 0)) {
      setCalcError("走行距離を入力してください");
      return;
    }
    setCalcError("");
    setRes(calculateFare(d, { needsCare: care, roundTrip, waitingMinutes: parseInt(waitingMinutes, 10) || 0 }));
  };

  const openMap = () => {
    if (!from && !to) return;
    const base = "https://www.google.com/maps/dir/?api=1&travelmode=driving";
    const origin = from ? `&origin=${encodeURIComponent(from)}` : "";
    const dest = to ? `&destination=${encodeURIComponent(to)}` : "";
    window.open(base + origin + dest, "_blank");
  };

  const goToReserve = () => {
    try {
      sessionStorage.setItem(PRICE_HANDOFF_KEY, JSON.stringify({ from, to }));
    } catch {}
    navigate("/reserve");
  };

  return (
    <div style={{ maxWidth: 480, margin: "0 auto", padding: "14px 14px 40px" }}>
      <Link to="/" style={{ color: C.green, fontWeight: 700, fontSize: 13, textDecoration: "none" }}>← メニューへ戻る</Link>
      <div style={{ ...card, marginTop: 10, padding: "12px 16px", background: C.orangeBg, borderLeft: `4px solid ${C.orange}` }}>
        <div style={{ fontSize: 11, color: C.orange, fontWeight: 600 }}>⚠ 料金はあくまで概算です。実際の料金は走行ルート・交通状況により変動します。</div>
      </div>
      <div style={card}>
        <ST icon="🧮" title="料金試算" />

        {/* 出発地・目的地 → Googleマップでルート確認 */}
        <div style={{ marginBottom: 14, padding: "12px 14px", background: C.blueBg, borderRadius: 10, border: `1px solid ${C.blue}30` }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: C.blue, marginBottom: 8 }}>🗺️ Googleマップでルートを確認</div>
          <FF label="出発地"><input type="text" placeholder="例：善通寺市役所" value={from} onChange={e => setFrom(e.target.value)} style={inp} /></FF>
          <FF label="目的地"><input type="text" placeholder="例：丸亀市民病院" value={to} onChange={e => setTo(e.target.value)} style={inp} /></FF>
          <button
            type="button"
            onClick={openMap}
            disabled={!from && !to}
            style={{ ...bGreen, background: C.blue, opacity: (!from && !to) ? 0.5 : 1, marginBottom: 0 }}
          >
            🗺️ Googleマップでルートを開く
          </button>
          <div style={{ fontSize: 10, color: C.textLight, marginTop: 6 }}>
            マップで距離を確認して、下の「走行距離」欄に入力してください。
          </div>
        </div>

        <FF label="走行距離（km）" required error={calcError}><input type="number" step="0.1" min="0" inputMode="decimal" placeholder="例: 5.2" value={km} onChange={e => setKm(e.target.value)} style={inp} /></FF>
        <Toggle active={care} onToggle={() => setCare(!care)} icon="🤝" label="身体介助等あり" sub="＋500円" color={C.orange} abg={C.orangeBg} />
        <Toggle active={roundTrip} onToggle={() => setRoundTrip(!roundTrip)} icon="🔄" label="往復で試算する" sub="開始運賃・加算運賃を2倍で計算" color={C.orange} abg={C.orangeBg} />
        {roundTrip && (
          <div style={{ fontSize: 11, color: C.orange, background: C.orangeBg, borderRadius: 8, padding: "8px 10px", marginBottom: 8 }}>
            💡 通院で待ち時間がある場合は、下の「待機時間」も選ぶと実際の料金に近づきます
          </div>
        )}
        <FF label="待機時間（病院での待ち時間など）">
          <select value={waitingMinutes} onChange={e => setWaitingMinutes(e.target.value)} style={inp}>
            {WAITING_MINUTE_OPTIONS.map(m => (
              <option key={m} value={m}>{m === 0 ? "0分（待機なし）" : `${m}分`}</option>
            ))}
          </select>
        </FF>
        <button type="button" onClick={calc} style={bGreen}>🚕 料金を計算する</button>
        {res && (
          <div style={{ marginTop: 14, borderRadius: 10, overflow: "hidden", border: `1px solid ${C.border}`, animation: "fadeIn 0.3s ease-out" }}>
            <div style={{ padding: "16px 14px", textAlign: "center", background: `linear-gradient(135deg,${C.greenBg},#f0f7e8)`, borderBottom: `1px solid ${C.border}` }}>
              <div style={{ fontSize: 10, color: C.textLight, letterSpacing: "0.1em", marginBottom: 3 }}>推定合計料金{res.roundTrip ? "（往復）" : "（片道）"}</div>
              <div style={{ fontSize: 34, fontWeight: 800, color: C.green, lineHeight: 1.1 }}>¥{fmt(res.total)}</div>
            </div>
            <div style={{ padding: "12px 14px" }}>
              <div style={{ fontSize: 10, fontWeight: 700, color: C.textLight, marginBottom: 6 }}>📋 内訳</div>
              <BR label={`開始運賃${res.roundTrip ? "（往復×2）" : ""}`} value={res.baseFare} bg={C.greenBg} color={C.green} />
              <BR label={`加算運賃（${parseFloat(km).toFixed(1)}km${res.roundTrip ? "×往復" : ""}）`} value={res.meterFare} bg={C.greenBg} color={C.green} />
              <BR label="迎車料金" value={res.pickupFee} bg={C.greenBg} color={C.green} />
              <BR label="福祉車両代" value={res.welfareFee} bg={C.orangeBg} color={C.orange} />
              {res.careFee > 0 && <BR label="身体介助等" value={res.careFee} bg={C.redBg} color={C.red} />}
              {res.waitingFee > 0 && <BR label={`待機料金（${res.waitingMinutes}分）`} value={res.waitingFee} bg={C.pinkBg} color={C.pink} />}
              <div style={{ display: "flex", justifyContent: "space-between", padding: "8px 10px", marginTop: 6, borderTop: `2px solid ${C.border}` }}>
                <span style={{ fontSize: 13, fontWeight: 700 }}>合計</span><span style={{ fontSize: 18, fontWeight: 800, color: C.green }}>¥{fmt(res.total)}</span>
              </div>
            </div>
            <div style={{ padding: "8px 14px", borderTop: `1px solid ${C.border}`, background: C.cream, fontSize: 10, color: C.textMid, lineHeight: 1.6 }}>
              開始運賃: {FARE.baseFare}円 ｜ 迎車料金: {FARE.pickupFee}円 ｜ 福祉車両代{fmt(FARE.welfareFee)}円は基本に含まれます
              <div style={{ color: C.textLight, marginTop: 2 }}>※ 実際の運賃は275mごと100円＋信号待ち等の時間加算です。この試算は時間加算分を含めた概算です。交通状況等により変動します。</div>
            </div>
            <div style={{ padding: "12px 14px", borderTop: `1px solid ${C.border}` }}>
              <button type="button" onClick={goToReserve} style={bOrange}>📅 この内容で予約に進む</button>
            </div>
          </div>
        )}
      </div>
      <Link to="/reserve" style={{ textDecoration: "none", display: "block" }}>
        <div style={{ ...card, padding: "14px 16px", marginBottom: 0, display: "flex", alignItems: "center", gap: 12, borderLeft: `4px solid ${C.orange}`, background: `linear-gradient(135deg,${C.orangeBg},#fff8f0)` }}>
          <span style={{ fontSize: 24 }}>📅</span><div><div style={{ fontSize: 14, fontWeight: 700, color: C.orange }}>予約はこちら →</div><div style={{ fontSize: 10, color: C.textLight, marginTop: 1 }}>空き状況を確認してそのまま予約</div></div>
        </div>
      </Link>
      <Footer />
    </div>
  );
}

// ============================================================
// 3. 予約システム
// ============================================================
// ============================================================
// 入力履歴とお気に入り（この端末のブラウザにだけ保存。サーバーには送らない）
// ============================================================
// 「わたしの情報」：予約した人が確認画面で保存を選んだときだけ、この端末に1人分を上書き保存する。
// 次回はボタン1つで入力できる。ほかの人の情報とは混ざらない（履歴とは別。サーバーにも送らない）。
// 日時・備考・ご依頼内容など、その回だけの内容は保存しない。
const PROFILE_KEY = "hakobite_my_profile_v1";
const PROFILE_FIELDS = [
  "name", "tel", "email", "careNotes",
  "bookerType", "bookerName", "bookerTel", "bookerTelSame", "familyHospitalStaffName",
  "serviceType", "from", "wardRoom", "to", "waypoints",
  "wheelchair", "careReq", "passengers", "destAssist", "payments",
];
function loadMyProfile() {
  try {
    const o = JSON.parse(localStorage.getItem(PROFILE_KEY) || "null");
    return o && o.data && typeof o.data.name === "string" && o.data.name.trim() ? o : null;
  } catch {
    return null;
  }
}
function saveMyProfile(bk) {
  const data = {};
  PROFILE_FIELDS.forEach(k => { if (bk[k] !== undefined) data[k] = bk[k]; });
  try {
    localStorage.setItem(PROFILE_KEY, JSON.stringify({ savedAt: new Date().toISOString(), data }));
    return true;
  } catch {
    return false;
  }
}
function clearMyProfile() {
  try { localStorage.removeItem(PROFILE_KEY); } catch {}
}

const HISTORY_KEY = "hakobite_input_history_v1";
const HISTORY_MAX = 12;  // 自動で残る履歴の上限
const FAV_MAX = 30;      // お気に入りの上限（履歴の上限では消えない）

const favKeyOf = (key) => (key === "places" ? "favPlaces" : "favNames");

function loadHistory() {
  const asList = (v) => (Array.isArray(v) ? v.filter(x => typeof x === "string" && x.trim()) : []);
  try {
    const o = JSON.parse(localStorage.getItem(HISTORY_KEY) || "{}");
    return {
      places: asList(o.places),
      names: asList(o.names),
      favPlaces: asList(o.favPlaces),
      favNames: asList(o.favNames),
    };
  } catch {
    return { places: [], names: [], favPlaces: [], favNames: [] };
  }
}

function saveHistory(h) {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(h)); } catch {}
  return h;
}

// 新しく使った値を先頭に積み、重複を除いて上限まで残す
function addToHistory(key, values) {
  const h = loadHistory();
  const incoming = (values || []).map(v => (v || "").trim()).filter(Boolean);
  const uniq = [];
  for (const v of [...incoming, ...h[key]]) if (!uniq.includes(v)) uniq.push(v);
  h[key] = uniq.slice(0, HISTORY_MAX);
  return saveHistory(h);
}

// ★の付け外し。お気に入りは履歴の上限で消えない
function toggleFavorite(key, value) {
  const h = loadHistory();
  const fk = favKeyOf(key);
  const v = (value || "").trim();
  if (!v) return h;
  if (h[fk].includes(v)) {
    h[fk] = h[fk].filter(x => x !== v);
    // ★を外しても候補からは消えないよう、履歴側に戻す
    if (!h[key].includes(v)) h[key] = [v, ...h[key]].slice(0, HISTORY_MAX);
  } else {
    h[fk] = [v, ...h[fk].filter(x => x !== v)].slice(0, FAV_MAX);
  }
  return saveHistory(h);
}

function removeFromHistory(key, value) {
  const h = loadHistory();
  h[key] = h[key].filter(v => v !== value);
  h[favKeyOf(key)] = h[favKeyOf(key)].filter(v => v !== value);
  return saveHistory(h);
}

// 病棟・病室をボタンで組み立てる（「3階」→「東病棟」→「3」「0」「5」で「3階東病棟 305号室」）
// 今の入力内容から階・病棟・号室を読み取って組み直すので、画面を戻っても続きから押せる
const WARD_FLOORS = ["1階", "2階", "3階", "4階", "5階", "6階", "7階", "8階"];
const WARD_WINGS = ["東病棟", "西病棟"];
function parseWard(value) {
  const v = value || "";
  return {
    floor: (v.match(/([1-8])階/) || [])[0] || "",
    wing: (v.match(/東病棟|西病棟/) || [])[0] || "",
    room: (v.match(/(\d+)号室/) || [])[1] || "",
  };
}
function composeWard(w) {
  return [w.floor + w.wing, w.room ? `${w.room}号室` : ""].filter(Boolean).join(" ");
}
function WardButtons({ value, onChange }) {
  const w = parseWard(value);
  const set = next => onChange(composeWard({ ...w, ...next }));
  const btn = (active, label, onClick, extra = {}) => (
    <button key={label} type="button" onClick={onClick} style={{
      padding: "9px 0", borderRadius: 8, fontWeight: 700, fontSize: 13, cursor: "pointer", minWidth: 0,
      border: `1.5px solid ${active ? C.green : C.border}`, background: active ? C.green : C.white, color: active ? C.white : C.text, ...extra,
    }}>{label}</button>
  );
  const digit = d => btn(false, d, () => set({ room: (w.room + d).slice(0, 4) }), { fontSize: 15 });
  return (
    <div style={{ background: C.greenBg, border: `1px solid ${C.green}40`, borderRadius: 10, padding: 8, marginTop: 6 }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 4, marginBottom: 6 }}>
        {WARD_FLOORS.map(f => btn(w.floor === f, f, () => set({ floor: w.floor === f ? "" : f })))}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 4, marginBottom: 6 }}>
        {WARD_WINGS.map(x => btn(w.wing === x, x, () => set({ wing: w.wing === x ? "" : x })))}
      </div>
      <div style={{ fontSize: 11, fontWeight: 700, color: C.green, marginBottom: 4 }}>
        号室（数字を続けて押す）{w.room && <span style={{ fontSize: 13 }}>：{w.room}号室</span>}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(6, minmax(0, 1fr))", gap: 4 }}>
        {["1", "2", "3", "4", "5"].map(digit)}
        {btn(false, "⌫", () => set({ room: w.room.slice(0, -1) }), { fontSize: 15, color: C.textMid })}
        {["6", "7", "8", "9", "0"].map(digit)}
        {btn(false, "全消去", () => onChange(""), { fontSize: 11, color: C.red })}
      </div>
    </div>
  );
}

function HistoryChips({ historyKey, history, setHistory, onPick, currentValue, label = "よく使う候補・前に入力したもの" }) {
  const favs = history[favKeyOf(historyKey)] || [];
  const rest = (history[historyKey] || []).filter(v => !favs.includes(v));
  const items = [...favs, ...rest];
  const trimmed = (currentValue || "").trim();
  const canAddFav = trimmed.length > 0 && !favs.includes(trimmed);
  if (items.length === 0 && !canAddFav) return null;

  return (
    <div style={{ marginBottom: 8 }}>
      {items.length > 0 && (
        <>
          <div style={{ fontSize: 10, color: C.textLight, marginBottom: 4 }}>{label}（名前をタップで入力／★でお気に入り）</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {items.map(v => {
              const isFav = favs.includes(v);
              return (
                <span key={v} style={{
                  display: "inline-flex", alignItems: "center", borderRadius: 99, overflow: "hidden",
                  background: isFav ? C.orangeBg : C.greenBg,
                  border: `1px solid ${isFav ? C.orange : C.green}40`,
                }}>
                  <button type="button" onClick={() => setHistory(toggleFavorite(historyKey, v))}
                    aria-label={isFav ? `${v} のお気に入りを外す` : `${v} をお気に入りに登録`}
                    style={{ background: "none", border: "none", cursor: "pointer", fontSize: 14, lineHeight: 1, padding: "8px 2px 8px 10px", color: isFav ? C.orange : "#c9c0b4" }}>
                    {isFav ? "★" : "☆"}
                  </button>
                  <button type="button" onClick={() => onPick(v)}
                    style={{ background: "none", border: "none", cursor: "pointer", fontSize: 12, fontWeight: 700, padding: "8px 4px", maxWidth: 200, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: isFav ? C.orange : C.green }}>
                    {v}
                  </button>
                  <button type="button" onClick={() => setHistory(removeFromHistory(historyKey, v))}
                    aria-label={`${v} を候補から消す`}
                    style={{ background: "none", border: "none", color: C.textLight, fontSize: 14, cursor: "pointer", lineHeight: 1, padding: "8px 10px 8px 4px" }}>
                    ×
                  </button>
                </span>
              );
            })}
          </div>
        </>
      )}
      {canAddFav && (
        <button type="button" onClick={() => setHistory(toggleFavorite(historyKey, trimmed))}
          style={{ marginTop: items.length > 0 ? 6 : 0, background: "none", border: "none", color: C.orange, fontSize: 12, fontWeight: 700, cursor: "pointer", padding: "4px 0", textDecoration: "underline" }}>
          ☆ 今の入力「{trimmed.length > 14 ? trimmed.slice(0, 14) + "…" : trimmed}」をお気に入りに登録
        </button>
      )}
    </div>
  );
}

function ReservationSystem() {
  const [step, setStep] = useState(getInitialReserveStep);
  const [formStep, setFormStep] = useState(0);
  const [slotBase, setSlotBase] = useState(null);  // カレンダーで最初にタップした時刻（±30分の基準）
  const [history, setHistory] = useState(loadHistory);
  const [myProfile, setMyProfile] = useState(loadMyProfile);
  const [profileApplied, setProfileApplied] = useState(false);  // 「保存した情報で入力する」を押した直後
  const [saveProfileChecked, setSaveProfileChecked] = useState(false);
  const [profileSavedNow, setProfileSavedNow] = useState(false);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitProgress, setSubmitProgress] = useState("");
  const [draftAvailable, setDraftAvailable] = useState(false);

  // 画面（step）が切り替わるたびに、前の画面のスクロール位置が残らないようトップへ戻す
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [step, formStep]);

  const DRAFT_KEY = "hakobite_reserve_draft_v1";
  const DRAFT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

  // 起動時にドラフトの有無をチェック
  useEffect(() => {
    let hasValidDraft = false;
    try {
      const raw = localStorage.getItem(DRAFT_KEY);
      if (raw) {
        const obj = JSON.parse(raw);
        if (obj && obj.savedAt) {
          if (Date.now() - new Date(obj.savedAt).getTime() > DRAFT_MAX_AGE_MS) {
            localStorage.removeItem(DRAFT_KEY);
          } else {
            hasValidDraft = true;
            setDraftAvailable(true);
          }
        }
      }
    } catch {}

    // 料金試算からの引き継ぎ（読んだら即削除。ドラフトがある場合はドラフトを優先し適用しない）
    try {
      const raw = sessionStorage.getItem(PRICE_HANDOFF_KEY);
      if (raw) {
        sessionStorage.removeItem(PRICE_HANDOFF_KEY);
        if (!hasValidDraft) {
          const handoff = JSON.parse(raw);
          if (handoff && (handoff.from || handoff.to)) {
            setBk(prev => ({ ...prev, from: handoff.from || prev.from, to: handoff.to || prev.to }));
          }
        }
      }
    } catch {}
  }, []);

  const restoreDraft = () => {
    try {
      const raw = localStorage.getItem(DRAFT_KEY);
      if (!raw) return;
      const { bk: savedBk, slot: savedSlot, durationMinutes: savedDuration, durationFromSearch: savedDurationFromSearch } = JSON.parse(raw);
      if (savedBk) setBk(savedBk);
      setDurationMinutes(typeof savedDuration === "number" ? savedDuration : 0);
      setDurationFromSearch(Boolean(savedDurationFromSearch));
      if (savedSlot) {
        setSlot(savedSlot);
        setSlotBase(savedSlot);
        setFormStep(0);
        setStep("form");
      }
      setDraftAvailable(false);
    } catch {}
  };

  const discardDraft = () => {
    try { localStorage.removeItem(DRAFT_KEY); } catch {}
    setDraftAvailable(false);
  };
  const [slot, setSlot] = useState(null);
  const [wOff, setWOff] = useState(0);
  const [lateOpen, setLateOpen] = useState(false);  // 18時以降の枠を出しているか
  const [busy, setBusy] = useState([]);
  const [errors, setErrors] = useState({});
  const [submitted, setSubmitted] = useState(false);
  const [recaptchaToken, setRecaptchaToken] = useState(null);
  const [showManualInput, setShowManualInput] = useState(false);
  const [manualDate, setManualDate] = useState("");
  const [manualHour, setManualHour] = useState("8");
  const [manualMinute, setManualMinute] = useState("0");
  const [showPinPrompt, setShowPinPrompt] = useState(false);
  const [pinInput, setPinInput] = useState("");
  const [pinError, setPinError] = useState("");
  const [pinAuthed, setPinAuthed] = useState(false);
  const [repeaters, setRepeaters] = useState([]);
  const [repeatersLoading, setRepeatersLoading] = useState(false);
  const [selectedRepeaterId, setSelectedRepeaterId] = useState("");

  const fetchRepeaters = async (pin) => {
    if (repeatersLoading) return false;
    setRepeatersLoading(true);
    try {
      const res = await fetch("/api/repeaters", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({ pin }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "リピーター情報を取得できませんでした");
      setRepeaters(Array.isArray(data.repeaters) ? data.repeaters : []);
      return true;
    } catch (e) {
      console.warn("リピーター取得失敗:", e);
      setPinError(e.message || "暗証番号を確認してください");
      return false;
    } finally {
      setRepeatersLoading(false);
    }
  };

  const openManualInput = () => {
    if (pinAuthed && repeaters.length > 0) {
      setShowManualInput(true);
    } else {
      setPinInput("");
      setPinError("");
      setShowPinPrompt(true);
    }
  };

  const submitPin = async () => {
    setPinError("");
    if (await fetchRepeaters(pinInput)) {
      setPinAuthed(true);
      setShowPinPrompt(false);
      setShowManualInput(true);
    }
  };

  const applyRepeaterToBk = (id) => {
    if (!id) return;
    const r = repeaters.find(x => String(x.id) === String(id));
    if (!r) return;
    setBk(prev => ({
      ...prev,
      name: r.customerName || prev.name,
      tel: r.customerPhone || prev.tel,
      email: r.customerEmail || prev.email,
      from: r.pickupLocation || prev.from,
      to: r.dropoffLocation || prev.to,
      serviceType: r.serviceType || prev.serviceType,
      wheelchair: r.wheelchairNeeded || prev.wheelchair,
      careNotes: r.careNotes || prev.careNotes,
    }));
  };

  useEffect(() => {
    window.onRecaptchaSuccess = (token) => setRecaptchaToken(token);
    window.onRecaptchaExpired = () => setRecaptchaToken(null);
    return () => {
      delete window.onRecaptchaSuccess;
      delete window.onRecaptchaExpired;
    };
  }, []);

  // 確認画面に切り替わったタイミングでreCAPTCHAを手動レンダリング
  useEffect(() => {
    if (step !== "confirm") return;
    const tryRender = () => {
      const el = document.querySelector(".g-recaptcha:not([data-rendered])");
      if (!el) return;
      if (window.grecaptcha && window.grecaptcha.render) {
        try {
          window.grecaptcha.render(el, {
            sitekey: "6LduB5YsAAAAALHBcveV6-7j2RFFqL0pepMX-KJw",
            callback: window.onRecaptchaSuccess,
            "expired-callback": window.onRecaptchaExpired,
          });
          el.setAttribute("data-rendered", "true");
        } catch (_) {}
      } else {
        setTimeout(tryRender, 300);
      }
    };
    setTimeout(tryRender, 100);
  }, [step]);
  const [bk, setBk] = useState({
    name: "", tel: "", email: "",
    serviceType: "",
    from: "", wardRoom: "", to: "",
    waypoints: [],
    workDetail: "",
    destAssist: "",
    wheelchair: "",
    careReq: "車の乗降介助程度",
    passengers: "1名",
    bookerType: "本人",
    bookerName: "",
    bookerTel: "",
    bookerTelSame: false,
    familyHospitalStaffName: "",
    careNotes: "",
    payments: ["現金"],
    note: ""
  });

  const [durationMinutes, setDurationMinutes] = useState(0);
  const [durationFromSearch, setDurationFromSearch] = useState(false);
  const [fallbackNotice, setFallbackNotice] = useState("");
  const [searchDate, setSearchDate] = useState(() => ymd(computeDefaultSearchStart().date));
  const [searchCalendarMonth, setSearchCalendarMonth] = useState(() => {
    const d = computeDefaultSearchStart().date;
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });
  const [searchStartHour, setSearchStartHour] = useState(() => String(computeDefaultSearchStart().hour).padStart(2, "0"));
  const [searchStartMinute, setSearchStartMinute] = useState("00");
  const [searchDurationHour, setSearchDurationHour] = useState("1");
  const [searchDurationMinute, setSearchDurationMinute] = useState("0");
  const [checkingAvailability, setCheckingAvailability] = useState(false);
  const [availabilityResult, setAvailabilityResult] = useState(null);

  const durMap = { "30分": 30, "1時間": 60, "1時間30分": 90, "2時間": 120, "2時間30分": 150, "3時間": 180, "3時間30分": 210, "4時間": 240, "5時間": 300, "6時間": 360, "7時間": 420, "8時間": 480 };
  const dn = ["日", "月", "火", "水", "木", "金", "土"];
  const bd = new Date(); bd.setHours(0, 0, 0, 0); bd.setDate(bd.getDate() + wOff * 7);
  const wd = Array.from({ length: 7 }, (_, i) => { const d = new Date(bd); d.setDate(d.getDate() + i); return d; });
  const lastHour = lateOpen ? LATE_END_HOUR : DAY_END_HOUR;
  const ts = []; for (let h = 8; h <= lastHour; h++) { ts.push({ h, m: 0 }); if (h < lastHour) ts.push({ h, m: 30 }); }
  const ub = (k, v) => setBk(p => ({ ...p, [k]: v }));

  const bookerRequiresName = ["ソーシャルワーカー", "ケアマネジャー", "家族・代理人", "施設担当者", "ふじ介護タクシー", "その他（本人以外）"].includes(bk.bookerType);
  const isFujiKaigo = bk.bookerType === "ふじ介護タクシー";
  const isFamilyBooker = bk.bookerType === "家族・代理人";
  const bookerNameLabel = isFamilyBooker ? "ご家族のお名前" : "ご担当者のお名前";
  const bookerTelLabel = isFamilyBooker ? "ご家族の電話番号" : "ご担当者連絡先";

  const refreshBusy = () => {
    setLoading(true);
    fetch("/api/slots").then(r => r.ok ? r.json() : []).then(d => setBusy((d || []).map(b => ({ start: Date.parse(b.start), end: Date.parse(b.end) })))).catch(() => setBusy([])).finally(() => setLoading(false));
  };

  useEffect(() => { refreshBusy(); }, []);

  const checkAvailability = async (overrideHour, overrideMinute) => {
    const hh = overrideHour ?? searchStartHour;
    const mm = overrideMinute ?? searchStartMinute;
    if (overrideHour) { setSearchStartHour(overrideHour); setSearchStartMinute(overrideMinute); }
    const durMins = parseInt(searchDurationHour, 10) * 60 + parseInt(searchDurationMinute, 10);
    if (durMins <= 0) { alert("ご利用時間を選択してください"); return; }
    setCheckingAvailability(true);
    setAvailabilityResult(null);
    try {
      const params = new URLSearchParams({ date: searchDate, start: `${hh}:${mm}`, duration: String(durMins) });
      const res = await fetch(`/api/availability?${params.toString()}`, { cache: "no-store" });
      if (res.status >= 500) throw new Error("availability service error");
      const data = await res.json();
      setAvailabilityResult({ ...data, checkedDurationMinutes: durMins });
    } catch (e) {
      console.warn("空き確認に失敗、カレンダー表示に切り替えます:", e);
      setFallbackNotice("⚠ ただいま空き確認が混み合っています。恐れ入りますが、下のカレンダーから空いている時間をお選びください。");
      refreshBusy();
      setStep("slots");
    } finally {
      setCheckingAvailability(false);
    }
  };

  const proceedToForm = () => {
    if (!availabilityResult || !availabilityResult.available) return;
    const d = new Date(`${searchDate}T${searchStartHour}:${searchStartMinute}:00`);
    setSlot(d.toISOString());
    setSlotBase(d.toISOString());
    setDurationMinutes(availabilityResult.checkedDurationMinutes);
    setDurationFromSearch(true);
    setFormStep(0);
    setStep("form");
  };

  // 入力中はドラフト自動保存（顧客情報を1つ以上入れたら）
  useEffect(() => {
    const hasContent = (bk.name || bk.tel || bk.from || bk.to || bk.email || bk.note || bk.careNotes);
    if (!hasContent) return;
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify({ bk, slot, durationMinutes, durationFromSearch, savedAt: new Date().toISOString() }));
    } catch {}
  }, [bk, slot, durationMinutes, durationFromSearch]);

  // 選んだ枠に対して所要時間が長すぎて次の予約と重なっていないか
  const conflictsFor = (mins) => {
    if (!slot || !mins) return false;
    return isRangeBusy(busy, new Date(slot).getTime(), mins);
  };
  const durationConflicts = () => conflictsFor(durationMinutes);

  // ステップごとの入力チェック（そのステップの項目だけを見る）
  const validateFormStep = (key) => {
    const e = {};
    const isTaxiSvc = bk.serviceType === "介護タクシー";
    if (key === "service" && !bk.serviceType) e.serviceType = "ご利用内容を選択してください";
    if (key === "route") {
      if (!bk.from.trim()) e.from = isTaxiSvc ? "出発地を入力してください" : "作業場所を入力してください";
      if (isTaxiSvc && !bk.to.trim()) e.to = "目的地を入力してください";
      if (!isTaxiSvc && !bk.workDetail.trim()) e.workDetail = "ご依頼内容を入力してください";
    }
    if (key === "equip" && !bk.wheelchair) e.wheelchair = "車椅子が必要かどうかを選択してください";
    if (key === "user") {
      if (!bk.name.trim()) e.name = "ご利用者のお名前を入力してください";
      if (isTaxiSvc && !bk.destAssist) e.destAssist = "目的地での付き添い・介助の要否を選択してください";
    }
    if (key === "duration") {
      if (!durationMinutes) e.duration = "所要時間の目安を選択してください";
      else if (durationConflicts()) e.duration = "この所要時間だと次のご予約と重なります。短くするか、別の時間帯をお選びください。";
    }
    if (key === "booker") {
      if (!bk.tel.trim()) e.tel = "電話番号を入力してください";
      if (bookerRequiresName && !isFujiKaigo && !bk.bookerName.trim()) e.bookerName = `${bookerNameLabel}を入力してください`;
      if (!(bk.payments || []).length) e.payments = "お支払い方法を選択してください";
    }
    setErrors(e);
    return Object.keys(e).length === 0;
  };

  // 確認画面へ進む直前の総点検（どこかのステップを飛ばしていないか）
  const validate = () => {
    const e = {};
    const isTaxiSvc = bk.serviceType === "介護タクシー";
    if (!bk.serviceType) e.serviceType = "ご利用内容を選択してください";
    if (!bk.name.trim()) e.name = "ご利用者のお名前を入力してください";
    if (!bk.tel.trim()) e.tel = "電話番号を入力してください";
    if (!bk.from.trim()) e.from = isTaxiSvc ? "出発地を入力してください" : "作業場所を入力してください";
    if (isTaxiSvc) {
      if (!bk.to.trim()) e.to = "目的地を入力してください";
      if (!bk.wheelchair) e.wheelchair = "車椅子が必要かどうかを選択してください";
      if (!bk.destAssist) e.destAssist = "目的地での付き添い・介助の要否を選択してください";
    } else if (!bk.workDetail.trim()) {
      e.workDetail = "ご依頼内容を入力してください";
    }
    if (!durationFromSearch && !durationMinutes) e.duration = "所要時間の目安を選択してください";
    if (!(bk.payments || []).length) e.payments = "お支払い方法を選択してください";
    if (bookerRequiresName && !isFujiKaigo && !bk.bookerName.trim()) e.bookerName = `${bookerNameLabel}を入力してください`;
    setErrors(e);
    return Object.keys(e).length === 0;
  };

  const applyMyProfile = () => {
    const p = loadMyProfile();
    if (!p) return;
    setBk(prev => ({ ...prev, ...p.data }));
    setErrors({});
    setProfileApplied(true);
    setSaveProfileChecked(true);  // 内容を直したら次回のために上書きできるよう、最初からチェックしておく
  };
  const forgetMyProfile = () => {
    if (!window.confirm("この端末に保存した情報を消しますか？")) return;
    clearMyProfile();
    setMyProfile(null);
    setProfileApplied(false);
  };
  useEffect(() => {
    if (!profileApplied || step !== "form" || !(durationFromSearch || durationMinutes)) return;
    setProfileApplied(false);
    setSubmitted(true);
    if (validate()) {
      setRecaptchaToken(null);
      setStep("confirm");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profileApplied, durationMinutes, durationFromSearch, step]);

  const goConfirm = (e) => {
    e.preventDefault();
    setSubmitted(true);
    if (validate()) {
      setRecaptchaToken(null); // 確認画面に来るたびにリセット
      setStep("confirm");
    } else {
      // バリデーション失敗：最初のエラー要素までスクロール
      setTimeout(() => {
        const firstError = document.querySelector('[data-error="true"]') || document.querySelector('input[style*="rgb(239, 68, 68)"]');
        if (firstError) {
          firstError.scrollIntoView({ behavior: 'smooth', block: 'center' });
          if (typeof firstError.focus === 'function') firstError.focus({ preventScroll: true });
        }
      }, 50);
    }
  };

  const submit = async () => {
    if (!recaptchaToken) {
      alert("「私はロボットではありません」にチェックを入れてください。");
      return;
    }
    const sMs = new Date(slot).getTime(), eMs = sMs + durationMinutes * 60000;
    if (isRangeBusy(busy, sMs, durationMinutes)) {
      alert(`選択された時間帯（${formatDuration(durationMinutes)}）は既に予約があります。`);
      setStep(durationFromSearch ? "search" : "slots");
      return;
    }
    const sD = new Date(slot), eD = new Date(eMs);
    const dStr = sD.toLocaleString("ja-JP", { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
    const eStr = `${eD.getHours()}:${eD.getMinutes().toString().padStart(2, "0")}`;

    // 移動時間（予約開始30分前）計算
    const startTimeStr = `${sD.getHours().toString().padStart(2, "0")}:${sD.getMinutes().toString().padStart(2, "0")}`;
    const startMins = timeToMinutes(startTimeStr);
    const travelStartTime = minutesToTime(startMins - 30);
    const travelEndTime = startTimeStr;
    const dateStr8 = `${sD.getFullYear()}/${(sD.getMonth()+1).toString().padStart(2,"0")}/${sD.getDate().toString().padStart(2,"0")}`;

    const bookerInfo = bookerRequiresName
      ? `■${bookerNameLabel}: ${bk.bookerName}\n■${bookerTelLabel}: ${bk.bookerTelSame ? bk.tel : bk.bookerTel}`
      : `■予約者区分: ${bk.bookerType}`;
    const familyInfo = isFujiKaigo ? `\n■家族・病院担当者名: ${bk.familyHospitalStaffName}` : "";
    const careNotesInfo = bk.careNotes ? `\n■ご利用に際しての留意事項: ${bk.careNotes}` : "";

    const wpList = (bk.waypoints || []).map(w => w.trim()).filter(Boolean);
    const det = [
      `■日時: ${dStr} ～ ${eStr} (${formatDuration(durationMinutes)})`,
      `■サービス: ${bk.serviceType}`,
      `■お名前（利用者）: ${bk.name}`,
      `■電話: ${bk.tel}`,
      `■メール: ${bk.email || "未入力"}`,
      bookerInfo + familyInfo + careNotesInfo,
      `■お迎え: ${bk.from}${bk.wardRoom ? `（${bk.wardRoom}）` : ""}`,
      ...(wpList.length ? [`■経由地: ${wpList.join(" → ")}`] : []),
      `■目的地: ${bk.to || "なし"}`,
      ...(bk.workDetail ? [`■ご依頼内容: ${bk.workDetail}`] : []),
      `■車椅子: ${bk.wheelchair}`,
      `■介助: ${bk.careReq}`,
      ...(bk.destAssist ? [`■目的地での付き添い・介助: ${bk.destAssist}`] : []),
      `■人数: ${bk.passengers}`,
      `■支払: ${(bk.payments || []).join(" / ")}`,
      `■備考: ${bk.note || "なし"}`
    ].join("\n");

    setSubmitting(true);
    setSubmitProgress("📅 カレンダーに登録中...");
    // 擬似進捗表示（バックエンドはステップを返さないので時間ベースで切替）
    const t1 = setTimeout(() => setSubmitProgress("✉️ 確認メール送信中..."), 1800);
    const t2 = setTimeout(() => setSubmitProgress("📊 業務管理に同期中..."), 3800);
    try {
      const r = await fetch("/api/reserve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          summary: `【予約】${bk.name}様 (${formatDuration(durationMinutes)})`,
          description: det,
          start: slot,
          duration_minutes: durationMinutes,
          name: bk.name,
          email: bk.email,
          tel: bk.tel,
          from: bk.from,
          wardRoom: bk.wardRoom,
          to: bk.to,
          wheelchair: bk.wheelchair,
          passengers: bk.passengers,
          payment: (bk.payments || []).join(" / "),
          note: bk.note,
          serviceType: bk.serviceType,
          careReq: bk.careReq,
          bookerType: bk.bookerType,
          bookerName: bk.bookerName,
          bookerTel: bk.bookerTelSame ? bk.tel : bk.bookerTel,
          bookerTelSame: bk.bookerTelSame,
          familyHospitalStaffName: bk.familyHospitalStaffName,
          careNotes: bk.careNotes,
          gcalTravelSummary: `【移動】${bk.name}様のお迎え準備`,
          gcalTravelStart: `${dateStr8} ${travelStartTime}`,
          gcalTravelEnd: `${dateStr8} ${travelEndTime}`
        })
      });
      if (r.ok) {
        setSubmitProgress("✓ 完了！");
        // 次回の入力を楽にするため、この端末にだけ入力履歴を残す
        addToHistory("names", [bk.name]);
        setHistory(addToHistory("places", [bk.from, ...wpList, bk.to]));
        if (saveProfileChecked && saveMyProfile(bk)) {
          setMyProfile(loadMyProfile());
          setProfileSavedNow(true);
        } else {
          setProfileSavedNow(false);
        }
        try { localStorage.removeItem(DRAFT_KEY); } catch {}
        setDraftAvailable(false);
        await new Promise(res => setTimeout(res, 400));
        setStep("success");
      } else if (r.status === 403) {
        alert("申し訳ありません、この通信環境からのご予約は受け付けておりません。お手数ですがお電話（080-4950-6821）でご連絡ください。");
      } else if (r.status === 409) {
        alert("申し訳ありません、直前に別のご予約が入りました。別の時間で再度お試しください。");
        setAvailabilityResult(null);
        setStep(durationFromSearch ? "search" : "slots");
      } else {
        alert("送信に失敗しました。");
      }
    } catch {
      alert("通信エラーが発生しました。");
    } finally {
      clearTimeout(t1);
      clearTimeout(t2);
      setSubmitting(false);
      setSubmitProgress("");
    }
  };

  const manualInputTrigger = (
    <div style={{ textAlign: "right", padding: "0 14px 4px" }}>
      <button onClick={openManualInput}
        style={{ background: "none", border: "none", color: "#ccc", fontSize: 16, cursor: "pointer", padding: "2px 4px", opacity: 0.5 }}
        title="日時を直接入力">≡</button>
    </div>
  );

  const manualInputModals = (
    <>
      {showPinPrompt && (
        <div onClick={() => setShowPinPrompt(false)}
          style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", zIndex: 9999, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
          <div onClick={e => e.stopPropagation()}
            style={{ background: "#fff", borderRadius: 20, width: "100%", maxWidth: 360, padding: "22px 18px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
              <span style={{ fontSize: 15, fontWeight: 800, color: C.text }}>管理者PIN</span>
              <button onClick={() => setShowPinPrompt(false)} style={{ background: "none", border: "none", fontSize: 22, cursor: "pointer", color: C.textLight }}>✕</button>
            </div>
            <p style={{ fontSize: 12, color: C.textMid, marginBottom: 10 }}>この機能は管理者専用です。PINを入力してください。</p>
            <input type="password" inputMode="numeric" autoFocus
              value={pinInput}
              onChange={e => { setPinInput(e.target.value); setPinError(""); }}
              onKeyDown={e => { if (e.key === "Enter") submitPin(); }}
              placeholder="PINコード"
              style={{ ...inp, fontSize: 18, letterSpacing: 4, textAlign: "center", borderColor: pinError ? C.red : C.border }} />
            {pinError && <div style={{ fontSize: 12, color: C.red, marginTop: 6 }}>{pinError}</div>}
            <button onClick={submitPin} style={{ ...bGreen, marginTop: 14 }}>認証する</button>
          </div>
        </div>
      )}

      {showManualInput && (
        <div onClick={() => setShowManualInput(false)}
          style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", zIndex: 9999, display: "flex", alignItems: "flex-end", justifyContent: "center" }}>
          <div onClick={e => e.stopPropagation()}
            style={{ background: "#fff", borderRadius: "20px 20px 0 0", width: "100%", maxWidth: 480, padding: "20px 16px 40px", maxHeight: "85vh", overflowY: "auto" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
              <span style={{ fontSize: 15, fontWeight: 800, color: C.text }}>日時を直接指定</span>
              <button onClick={() => setShowManualInput(false)} style={{ background: "none", border: "none", fontSize: 22, cursor: "pointer", color: C.textLight }}>✕</button>
            </div>

            {/* リピーター選択 */}
            <div style={{ marginBottom: 14, padding: 12, background: C.greenBg, borderRadius: 10, border: `1px solid ${C.border}` }}>
              <label style={{ fontSize: 12, fontWeight: 700, color: C.textMid, display: "block", marginBottom: 6 }}>
                ⭐ リピーターから選択（任意）{repeatersLoading && " 読込中..."}
              </label>
              <select value={selectedRepeaterId}
                onChange={e => { setSelectedRepeaterId(e.target.value); applyRepeaterToBk(e.target.value); }}
                style={{ ...inp, fontSize: 14 }}>
                <option value="">— 選択しない —</option>
                {repeaters.map(r => (
                  <option key={r.id} value={r.id}>
                    {r.customerName || "（名前なし）"}{r.customerPhone ? ` / ${r.customerPhone}` : ""}
                  </option>
                ))}
              </select>
              {selectedRepeaterId && (
                <div style={{ fontSize: 11, color: C.green, marginTop: 6, fontWeight: 700 }}>
                  ✓ 次の画面で名前・電話・住所などが自動入力されます
                </div>
              )}
            </div>

            <div style={{ marginBottom: 12 }}>
              <label style={{ fontSize: 12, fontWeight: 700, color: C.textMid, display: "block", marginBottom: 4 }}>日付</label>
              <input type="date" value={manualDate} onChange={e => setManualDate(e.target.value)}
                style={{ ...inp, fontSize: 15 }} />
            </div>
            <div style={{ display: "flex", gap: 10, marginBottom: 20 }}>
              <div style={{ flex: 1 }}>
                <label style={{ fontSize: 12, fontWeight: 700, color: C.textMid, display: "block", marginBottom: 4 }}>時</label>
                <select value={manualHour} onChange={e => setManualHour(e.target.value)} style={{ ...inp, fontSize: 15 }}>
                  {Array.from({ length: 11 }, (_, i) => i + 8).map(h => <option key={h} value={h}>{h}時</option>)}
                </select>
              </div>
              <div style={{ flex: 1 }}>
                <label style={{ fontSize: 12, fontWeight: 700, color: C.textMid, display: "block", marginBottom: 4 }}>分</label>
                <select value={manualMinute} onChange={e => setManualMinute(e.target.value)} style={{ ...inp, fontSize: 15 }}>
                  {Array.from({ length: 12 }, (_, i) => i * 5).map(m => <option key={m} value={m}>{String(m).padStart(2, "0")}分</option>)}
                </select>
              </div>
            </div>
            <button onClick={() => {
              if (!manualDate) { alert("日付を選択してください"); return; }
              const d = new Date(manualDate);
              d.setHours(parseInt(manualHour), parseInt(manualMinute), 0, 0);
              if (d < new Date()) { alert("過去の日時は選択できません"); return; }
              if (selectedRepeaterId) applyRepeaterToBk(selectedRepeaterId);
              setSlot(d.toISOString());
              setSlotBase(d.toISOString());
              setDurationFromSearch(false);
              setDurationMinutes(0);
              setFormStep(0);
              setShowManualInput(false);
              setStep("form");
            }} style={bGreen}>この日時で予約へ進む</button>
          </div>
        </div>
      )}
    </>
  );

  // --- 完了 ---
  if (step === "success") return (
    <div style={{ maxWidth: 480, margin: "0 auto", padding: "36px 14px", textAlign: "center" }}>
      <div style={{ ...card, animation: "slideUp 0.4s ease-out" }}>
        <div style={{ fontSize: 50, marginBottom: 12 }}>✅</div>
        <h2 style={{ color: C.green, marginBottom: 8, fontSize: 18 }}>ご予約ありがとうございます</h2>
        <p style={{ color: C.textMid, fontSize: 13, lineHeight: 1.8, marginBottom: 6 }}>ご予約内容を受け付けました。</p>
        {bk.email && (
          <div style={{ background: C.blueBg, border: `1px solid ${C.blue}30`, borderRadius: 8, padding: "10px 14px", marginBottom: 16, fontSize: 12, color: C.blue }}>
            📧 <strong>{bk.email}</strong> 宛に予約内容をお送りしました
          </div>
        )}
        {!["ソーシャルワーカー", "ふじ介護タクシー"].includes(bk.bookerType) && (
          <p style={{ color: C.textMid, fontSize: 12, lineHeight: 1.7, marginBottom: 20 }}>確認のご連絡を差し上げます。</p>
        )}
        {profileSavedNow && (
          <div style={{ background: C.greenBg, border: `1px solid ${C.green}40`, borderRadius: 8, padding: "10px 14px", marginBottom: 16, fontSize: 12, color: C.green, textAlign: "left", lineHeight: 1.6 }}>
            📋 今回の入力内容をこの端末に保存しました。次回は日時を選んだあと「保存した情報で入力する」を押すと、入力を省けます。
          </div>
        )}
        <button onClick={() => { setAvailabilityResult(null); setDurationFromSearch(false); refreshBusy(); setStep("slots"); setWOff(0); }} style={bGreen}>カレンダーに戻る</button>
      </div>
    </div>
  );

  // --- 確認画面 ---
  if (step === "confirm") {
    const isTaxiConfirm = bk.serviceType === "介護タクシー";
    const sD = slot ? new Date(slot) : null;
    const eD = sD ? new Date(sD.getTime() + durationMinutes * 60000) : null;
    const dateStr = sD ? sD.toLocaleString("ja-JP", { year: "numeric", month: "long", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" }) : "";
    const endStr = eD ? `${eD.getHours()}:${eD.getMinutes().toString().padStart(2, "0")}` : "";
    return (
      <div style={{ maxWidth: 480, margin: "0 auto", padding: "14px 14px 40px", animation: "slideUp 0.35s ease-out" }}>
        {submitting && (
          <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.55)", zIndex: 10000, display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
            <div style={{ background: "#fff", borderRadius: 18, padding: "28px 24px", maxWidth: 320, width: "100%", textAlign: "center", boxShadow: "0 10px 40px rgba(0,0,0,0.2)" }}>
              <div style={{ fontSize: 32, marginBottom: 12, animation: "spin 1.2s linear infinite", display: "inline-block" }}>⏳</div>
              <div style={{ fontSize: 15, fontWeight: 800, color: C.text, marginBottom: 8 }}>予約を送信しています</div>
              <div style={{ fontSize: 13, color: C.textMid, minHeight: 20 }}>{submitProgress}</div>
              <div style={{ fontSize: 11, color: C.textLight, marginTop: 14 }}>少々お待ちください…</div>
            </div>
          </div>
        )}
        <button onClick={() => setStep("form")} style={{ background: "none", border: "none", color: C.green, fontWeight: 700, fontSize: 13, cursor: "pointer", marginBottom: 10, padding: 0 }}>← 入力内容を修正する</button>

        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 4, marginBottom: 14, flexWrap: "wrap" }}>
          <span style={{ background: C.greenBg, color: C.green, fontWeight: 700, padding: "3px 8px", borderRadius: 10, fontSize: 10 }}>① 日時選択 ✓</span>
          <span style={{ color: C.border, fontSize: 11 }}>→</span>
          <span style={{ background: C.greenBg, color: C.green, fontWeight: 700, padding: "3px 8px", borderRadius: 10, fontSize: 10 }}>② 詳細入力 ✓</span>
          <span style={{ color: C.border, fontSize: 11 }}>→</span>
          <span style={{ background: C.orangeBg, color: C.orange, fontWeight: 700, padding: "3px 8px", borderRadius: 10, fontSize: 10 }}>③ 内容確認</span>
          <span style={{ color: C.border, fontSize: 11 }}>→</span>
          <span style={{ color: C.textLight, fontSize: 10 }}>④ 完了</span>
        </div>

        <div style={{ ...card, borderTop: `4px solid ${C.orange}` }}>
          <ST icon="📋" title="予約内容の確認" />
          <div style={{ fontSize: 12, color: C.textMid, marginBottom: 14, padding: "8px 10px", background: C.orangeBg, borderRadius: 8 }}>
            以下の内容でよろしいですか？送信前に必ずご確認ください。
          </div>

          <div style={{ background: C.greenBg, borderRadius: 10, padding: "12px 14px", marginBottom: 14 }}>
            <div style={{ fontSize: 11, color: C.textLight, marginBottom: 2 }}>📅 日時</div>
            <div style={{ fontSize: 15, fontWeight: 800, color: C.green }}>{dateStr}</div>
            <div style={{ fontSize: 12, color: C.textMid, marginTop: 2 }}>〜 {endStr}（{formatDuration(durationMinutes)}）</div>
            {isNightStart(slot) && <div style={{ fontSize: 12, color: "#6d28d9", fontWeight: 700, marginTop: 6 }}>🌙 {NIGHT_FEE_NOTE}</div>}
          </div>

          <div style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: C.textLight, marginBottom: 4, paddingBottom: 4, borderBottom: `2px solid ${C.borderLight}` }}>👤 お客様情報</div>
            <ConfirmRow label="利用者氏名" value={bk.name} highlight />
            <ConfirmRow label="電話番号" value={bk.tel} />
            <ConfirmRow label="メールアドレス" value={bk.email || "未入力"} />
            <ConfirmRow label="予約者区分" value={bk.bookerType} />
            {bookerRequiresName && !isFujiKaigo && <ConfirmRow label={bookerNameLabel} value={bk.bookerName} highlight />}
            {bookerRequiresName && <ConfirmRow label={bookerTelLabel} value={bk.bookerTelSame ? bk.tel + "（利用者と同じ）" : bk.bookerTel} />}
            {isFujiKaigo && bk.familyHospitalStaffName && <ConfirmRow label="家族・病院担当者名" value={bk.familyHospitalStaffName} />}
            {bk.careNotes && <ConfirmRow label="ご利用上の留意事項" value={bk.careNotes} />}
          </div>

          <div style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: C.textLight, marginBottom: 4, paddingBottom: 4, borderBottom: `2px solid ${C.borderLight}` }}>📍 サービス・行程</div>
            <ConfirmRow label="サービス種別" value={bk.serviceType} />
            <ConfirmRow label={isTaxiConfirm ? "お迎え場所" : "作業場所"} value={bk.from} />
            {bk.wardRoom && <ConfirmRow label="病棟・病室" value={bk.wardRoom} />}
            {isTaxiConfirm && (bk.waypoints || []).filter(w => w.trim()).length > 0 && (
              <ConfirmRow label="経由地" value={(bk.waypoints || []).filter(w => w.trim()).join(" → ")} highlight />
            )}
            {isTaxiConfirm && <ConfirmRow label="目的地" value={bk.to || "未入力"} />}
            {!isTaxiConfirm && <ConfirmRow label="ご依頼内容" value={bk.workDetail} highlight />}
          </div>

          <div style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: C.textLight, marginBottom: 4, paddingBottom: 4, borderBottom: `2px solid ${C.borderLight}` }}>{isTaxiConfirm ? "♿ 介助・車椅子" : "♿ 介助"}</div>
            <ConfirmRow label="介助の必要性" value={bk.careReq} />
            {isTaxiConfirm && <ConfirmRow label="車椅子" value={bk.wheelchair} highlight />}
            {isTaxiConfirm && bk.destAssist && <ConfirmRow label="目的地での付き添い" value={bk.destAssist} />}
            <ConfirmRow label={isTaxiConfirm ? "乗車人数" : "人数"} value={bk.passengers} />
          </div>

          <div style={{ marginBottom: 14 }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: C.textLight, marginBottom: 4, paddingBottom: 4, borderBottom: `2px solid ${C.borderLight}` }}>💳 お支払い・備考</div>
            <ConfirmRow label="支払方法" value={(bk.payments || []).join(" / ")} />
            <ConfirmRow label="備考" value={bk.note || "なし"} />
          </div>

          {/* キャンセル案内 */}
          <div style={{ background: C.cream, border: `1px solid ${C.border}`, borderRadius: 8, padding: "10px 14px", marginBottom: 14, fontSize: 12, color: C.textMid, lineHeight: 1.7 }}>
            📞 <strong>ご予約のキャンセルは電話にて承ります。</strong>
          </div>

          {bk.email ? (
            <div style={{ background: C.blueBg, border: `1px solid ${C.blue}40`, borderRadius: 8, padding: "10px 14px", marginBottom: 16 }}>
              <div style={{ fontSize: 12, color: C.blue, fontWeight: 600, marginBottom: 2 }}>📧 予約確認メールについて</div>
              <div style={{ fontSize: 12, color: C.text, lineHeight: 1.7 }}>
                ご予約が完了しましたら、入力いただいたメールアドレス<br />
                <strong style={{ color: C.blue }}>{bk.email}</strong><br />
                宛に予約内容をお送りします。
              </div>
            </div>
          ) : (
            <div style={{ background: C.cream, border: `1px solid ${C.borderLight}`, borderRadius: 8, padding: "10px 14px", marginBottom: 16 }}>
              <div style={{ fontSize: 12, color: C.textMid, lineHeight: 1.7 }}>
                💡 メールアドレスを入力いただくと、予約内容をメールでお送りできます。<br />
                <button onClick={() => setStep("form")} style={{ background: "none", border: "none", color: C.green, fontWeight: 700, fontSize: 12, cursor: "pointer", padding: 0, textDecoration: "underline" }}>← 戻って入力する</button>
              </div>
            </div>
          )}

          {/* 次回のために保存（この端末だけ・1人分を上書き） */}
          <label style={{ display: "flex", gap: 10, alignItems: "flex-start", background: C.cream, border: `1px solid ${C.borderLight}`, borderRadius: 8, padding: "10px 12px", marginBottom: 14, cursor: "pointer" }}>
            <input type="checkbox" checked={saveProfileChecked} onChange={e => setSaveProfileChecked(e.target.checked)} style={{ width: 20, height: 20, marginTop: 1, flexShrink: 0, accentColor: C.green }} />
            <span style={{ fontSize: 13, color: C.text, lineHeight: 1.6 }}>
              <strong>次回のために、今回の入力内容をこの端末に保存する</strong>
              <span style={{ display: "block", fontSize: 11, color: C.textMid, marginTop: 2 }}>
                ご利用者・ご予約者・ご連絡先・行き先などを1件分だけ保存します（前に保存した内容は上書き）。日時と備考は保存しません。家族や施設で共用している端末ではチェックしないでください。
              </span>
            </span>
          </label>

          {/* reCAPTCHA */}
          <div style={{ marginBottom: 14 }}>
            <div
              className="g-recaptcha"
              data-sitekey="6LduB5YsAAAAALHBcveV6-7j2RFFqL0pepMX-KJw"
              data-callback="onRecaptchaSuccess"
              data-expired-callback="onRecaptchaExpired"
            ></div>
          </div>

          <button onClick={submit} disabled={submitting || !recaptchaToken} style={{ ...bOrange, opacity: (submitting || !recaptchaToken) ? 0.6 : 1 }}>
            {submitting ? "送信中..." : "✅ この内容で予約を確定する"}
          </button>
          <button onClick={() => setStep("form")} style={{ width: "100%", padding: 12, border: `1px solid ${C.border}`, borderRadius: 10, background: C.white, color: C.textMid, fontSize: 14, cursor: "pointer", marginTop: 8 }}>
            ← 入力内容を修正する
          </button>
        </div>
        <Footer />
      </div>
    );
  }

  // --- 予約フォーム ---
  if (step === "form") {
    const sD = slot ? new Date(slot) : null;
    const isTaxi = bk.serviceType === "介護タクシー";
    const stepKeys = [
      ...(durationFromSearch ? [] : ["duration"]),
      "service",
      "route",
      ...(isTaxi ? ["equip", "care"] : []),
      "user",
    ];
    const stepLabels = { duration: "所要時間", service: "ご利用内容", route: "行き先", equip: "車椅子", care: "介助", user: "お客様情報" };
    // 1つ選ぶだけのステップは、タップしたらそのまま次へ進む
    const autoAdvanceKeys = ["duration", "service", "equip", "care"];
    const curIdx = Math.min(formStep, stepKeys.length - 1);
    const curKey = stepKeys[curIdx];
    const isLastStep = curIdx === stepKeys.length - 1;
    const isAutoStep = autoAdvanceKeys.includes(curKey);
    // 選択済みの値（戻ってきたときに「次へ」を出すかの判定に使う）
    const autoStepValue = curKey === "duration" ? durationMinutes
      : curKey === "service" ? bk.serviceType
      : curKey === "equip" ? bk.wheelchair
      : curKey === "care" ? bk.careReq : "";
    // タップ直後に選択が見えるよう、少しだけ待ってから次へ
    const autoNext = () => setTimeout(() => { setErrors({}); setFormStep(i => i + 1); }, 220);

    const scrollToFirstError = () => {
      setTimeout(() => {
        const el = document.querySelector('[data-error="true"]');
        if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 50);
    };

    const goNext = (e) => {
      e.preventDefault();
      if (!validateFormStep(curKey)) { scrollToFirstError(); return; }
      if (isLastStep) {
        setSubmitted(true);
        if (validate()) { setRecaptchaToken(null); setStep("confirm"); }
        else scrollToFirstError();
      } else {
        setErrors({});
        setFormStep(curIdx + 1);
      }
    };

    const goBack = () => {
      setErrors({});
      if (curIdx === 0) setStep(durationFromSearch ? "search" : "slots");
      else setFormStep(curIdx - 1);
    };

    const wpUpdate = (i, v) => { const arr = [...(bk.waypoints || [])]; arr[i] = v; ub("waypoints", arr); };
    const wpRemove = (i) => ub("waypoints", (bk.waypoints || []).filter((_, j) => j !== i));
    const wpAdd = () => ub("waypoints", [...(bk.waypoints || []), ""]);

    const bigChoice = (active) => ({
      width: "100%", textAlign: "left", padding: "16px 14px", marginBottom: 10, cursor: "pointer",
      borderRadius: 10, border: `2px solid ${active ? C.green : C.borderLight}`,
      background: active ? C.greenBg : C.white,
    });

    return (
      <div style={{ maxWidth: 480, margin: "0 auto", padding: "14px 14px 40px" }}>
        <button onClick={goBack} style={{ background: "none", border: "none", color: C.green, fontWeight: 700, fontSize: 13, cursor: "pointer", marginBottom: 10, padding: 0 }}>
          {curIdx === 0 ? (durationFromSearch ? "← 条件を変える" : "← 空き状況に戻る") : "← 前に戻る"}
        </button>

        {/* 進み具合 */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 3, marginBottom: 12, flexWrap: "wrap" }}>
          {stepKeys.map((k, i) => (
            <span key={k} style={{
              fontSize: 10, fontWeight: 700, padding: "3px 7px", borderRadius: 10,
              background: i < curIdx ? C.greenBg : i === curIdx ? C.orangeBg : "transparent",
              color: i < curIdx ? C.green : i === curIdx ? C.orange : C.textLight,
            }}>
              {i + 1}{stepLabels[k]}{i < curIdx ? " ✓" : ""}
            </span>
          ))}
          <span style={{ fontSize: 10, color: C.textLight, padding: "3px 5px" }}>→ 確認</span>
        </div>

        {/* 選択した日時 */}
        <div style={{ ...card, padding: "12px 16px", background: C.greenBg, borderLeft: `4px solid ${C.green}` }}>
          <div style={{ fontSize: 10, color: C.textLight, marginBottom: 2 }}>選択した日時</div>
          <div style={{ fontSize: 15, fontWeight: 700, color: C.green }}>📅 {sD ? sD.toLocaleString("ja-JP", { year: "numeric", month: "long", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" }) : ""}</div>
          {durationMinutes > 0 && sD && (
            <div style={{ fontSize: 12, color: C.textMid, marginTop: 3 }}>
              〜 {minutesToTime(sD.getHours() * 60 + sD.getMinutes() + durationMinutes)}（{formatDuration(durationMinutes)}）
            </div>
          )}
        </div>

        {curIdx === 0 && myProfile && (
          <div style={{ ...card, background: C.blueBg, border: `1.5px solid ${C.blue}40` }}>
            <div style={{ fontSize: 13, fontWeight: 800, color: C.blue, marginBottom: 4 }}>📋 この端末に保存した情報があります</div>
            <div style={{ fontSize: 13, color: C.text, marginBottom: 10, lineHeight: 1.6 }}>
              {myProfile.data.name} 様{myProfile.data.from ? `／${myProfile.data.from}${myProfile.data.to ? " → " + myProfile.data.to : ""}` : ""}
            </div>
            {profileApplied ? (
              <div style={{ fontSize: 13, fontWeight: 700, color: C.green }}>✓ 入力しました。下で開始時刻と所要時間を選ぶと、確認画面に進みます。</div>
            ) : (
              <button type="button" onClick={applyMyProfile} style={{ ...bGreen, background: C.blue, marginBottom: 0 }}>この情報で入力する</button>
            )}
            <button type="button" onClick={forgetMyProfile} style={{ background: "none", border: "none", color: C.textLight, fontSize: 11, textDecoration: "underline", cursor: "pointer", marginTop: 8, padding: 0 }}>保存した情報を消す</button>
          </div>
        )}

        <form onSubmit={goNext}>
          {/* 所要時間 */}
          {curKey === "duration" && (
            <div style={card}>
              <ST icon="🕐" title="開始時刻" />
              {(() => {
                const base = slotBase ? new Date(slotBase) : sD;
                if (!base) return null;
                const nowMs = Date.now();
                const opts = [];
                for (let off = -30; off <= 30; off += 5) {
                  const d = new Date(base.getTime() + off * 60000);
                  opts.push({
                    iso: d.toISOString(),
                    label: `${d.getHours()}:${d.getMinutes().toString().padStart(2, "0")}${off === 0 ? "（カレンダーで選んだ時刻）" : ""}`,
                    past: d.getTime() < nowMs,
                    // 移動の時間を含めて前後の予定と重なる時刻は選べない（カレンダーの×と同じ判定）
                    busy: isRangeBusy(busy, d.getTime(), MIN_BOOKING_MIN),
                    // 開始は23時まで（日付をまたぐ開始時刻も選べない）
                    late: d.getDate() !== base.getDate() || d.getHours() * 60 + d.getMinutes() > LATE_END_HOUR * 60,
                  });
                }
                return (
                  <>
                    <select
                      value={slot || ""}
                      onChange={e => {
                        const v = e.target.value;
                        setSlot(v);
                        // 変更後の開始時刻で重なる場合は所要時間の選択を外す
                        const sMs = new Date(v).getTime();
                        if (durationMinutes && isRangeBusy(busy, sMs, durationMinutes)) {
                          setDurationMinutes(0);
                        }
                      }}
                      style={{ ...inp, fontWeight: 700 }}>
                      {opts.map(o => <option key={o.iso} value={o.iso} disabled={o.past || o.busy || o.late}>{o.label}{o.past ? "（過去）" : o.late ? "（23時まで）" : o.busy ? "（予約不可）" : ""}</option>)}
                    </select>
                    <div style={{ fontSize: 11, color: C.textLight, marginTop: 6, marginBottom: isNightStart(slot) ? 6 : 16 }}>
                      5分単位で前後30分まで調整できます。前後の予定に重なる時刻や、予定が終わってから1時間以内の時刻は選べません。
                    </div>
                    {isNightStart(slot) && (
                      <div style={{ fontSize: 12, color: "#6d28d9", fontWeight: 700, background: "#f5f3ff", border: "1px solid #ddd6fe", borderRadius: 8, padding: "8px 10px", marginBottom: 16 }}>🌙 {NIGHT_FEE_NOTE}</div>
                    )}
                  </>
                );
              })()}

              <ST icon="⏱" title="どのくらいかかりそうですか？" />
              <div data-error={errors.duration ? "true" : undefined}>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 8 }}>
                  {Object.entries(durMap).map(([label, mins]) => {
                    const active = durationMinutes === mins;
                    const ng = conflictsFor(mins);
                    return (
                      <button key={label} type="button" disabled={ng}
                        onClick={() => { setDurationMinutes(mins); setErrors(p => ({ ...p, duration: "" })); autoNext(); }}
                        style={{
                          padding: "14px 4px", borderRadius: 8, minWidth: 0,
                          cursor: ng ? "default" : "pointer",
                          border: `2px solid ${active ? C.green : C.borderLight}`,
                          background: active ? C.green : ng ? C.borderLight : C.white,
                          color: active ? "#fff" : ng ? "#bbb" : C.text,
                          fontSize: 14, fontWeight: active ? 800 : 600,
                        }}>
                        {label}
                      </button>
                    );
                  })}
                </div>
                {Object.values(durMap).every(m => conflictsFor(m)) ? (
                  <div style={{ fontSize: 12, color: C.red, fontWeight: 700, marginTop: 8 }}>
                    ⚠ この開始時刻は次のご予約と重なります。上の開始時刻を変えてください。
                  </div>
                ) : (
                  <div style={{ fontSize: 11, color: C.textLight, marginTop: 8 }}>
                    おおよそで構いません。灰色は次のご予約と重なるため選べません。
                  </div>
                )}
                {errors.duration && <div style={{ fontSize: 11, color: C.red, marginTop: 6 }}>⚠ {errors.duration}</div>}
              </div>
            </div>
          )}

          {/* ご利用内容 */}
          {curKey === "service" && (
            <div style={card}>
              <ST icon="🚕" title="ご利用内容をお選びください" />
              <div data-error={errors.serviceType ? "true" : undefined}>
                <button type="button" onClick={() => { ub("serviceType", "介護タクシー"); setErrors({}); autoNext(); }} style={bigChoice(isTaxi)}>
                  <div style={{ fontSize: 15, fontWeight: 800, color: isTaxi ? C.green : C.text }}>🚕 介護タクシー</div>
                  <div style={{ fontSize: 11, color: C.textLight, marginTop: 3 }}>通院・退院・外出などの送迎</div>
                </button>
                <button type="button" onClick={() => { ub("serviceType", "生活支援"); ub("wheelchair", "利用なし"); ub("destAssist", ""); setErrors({}); autoNext(); }} style={bigChoice(bk.serviceType === "生活支援")}>
                  <div style={{ fontSize: 15, fontWeight: 800, color: bk.serviceType === "生活支援" ? C.green : C.text }}>🛍 生活支援</div>
                  <div style={{ fontSize: 11, color: C.textLight, marginTop: 3 }}>買い物代行・安否確認・その他のお手伝い</div>
                </button>
                {errors.serviceType && <div style={{ fontSize: 11, color: C.red, marginTop: 3 }}>⚠ {errors.serviceType}</div>}
              </div>
            </div>
          )}

          {/* 行き先 */}
          {curKey === "route" && (
            <div style={card}>
              <ST icon="📍" title={isTaxi ? "出発地と目的地" : "作業場所とご依頼内容"} />
              <FF label={isTaxi ? "出発地" : "作業場所"} required error={errors.from}>
                <HistoryChips historyKey="places" history={history} setHistory={setHistory} currentValue={bk.from} label={isTaxi ? "よく使う出発地・前に入力したもの" : "よく使う場所・前に入力したもの"} onPick={v => { ub("from", v); setErrors(p => ({ ...p, from: "" })); }} />
                <textarea placeholder="住所・施設名など" value={bk.from} onChange={e => { ub("from", e.target.value); setErrors(p => ({ ...p, from: "" })); }} style={{ ...inp, minHeight: 56, resize: "vertical", borderColor: errors.from ? C.red : C.border }} />
              </FF>
              <FF label="病棟・病室など（任意・ボタンを続けて押すと入ります）">
                <input type="text" placeholder="例：3階東病棟 305号室" value={bk.wardRoom} onChange={e => ub("wardRoom", e.target.value)} style={inp} />
                <WardButtons value={bk.wardRoom} onChange={v => ub("wardRoom", v)} />
              </FF>

              {isTaxi && (
                <>
                  <FF label="経由地（任意）">
                    {(bk.waypoints || []).map((w, i) => (
                      <div key={i} style={{ display: "flex", gap: 6, marginBottom: 6 }}>
                        <input type="text" placeholder={`経由地${i + 1}（例：○○薬局）`} value={w} onChange={e => wpUpdate(i, e.target.value)} style={inp} />
                        <button type="button" onClick={() => wpRemove(i)} style={{ flexShrink: 0, padding: "0 12px", borderRadius: 8, border: `1px solid ${C.border}`, background: C.white, color: C.textMid, fontSize: 12, cursor: "pointer" }}>削除</button>
                      </div>
                    ))}
                    {(bk.waypoints || []).length > 0 && (
                      <HistoryChips historyKey="places" history={history} setHistory={setHistory} label="最後の経由地に入れる" onPick={v => { const arr = [...(bk.waypoints || [])]; arr[arr.length - 1] = v; ub("waypoints", arr); }} />
                    )}
                    <button type="button" onClick={wpAdd} style={{ width: "100%", padding: "10px", borderRadius: 8, border: `1.5px dashed ${C.border}`, background: C.cream, color: C.textMid, fontSize: 13, fontWeight: 700, cursor: "pointer" }}>＋ 経由地を追加する</button>
                    <div style={{ fontSize: 10, color: C.textLight, marginTop: 4 }}>途中で立ち寄る場所があれば追加してください</div>
                  </FF>
                  <FF label="目的地" required error={errors.to}>
                    <HistoryChips historyKey="places" history={history} setHistory={setHistory} currentValue={bk.to} label="よく使う目的地・前に入力したもの" onPick={v => { ub("to", v); setErrors(p => ({ ...p, to: "" })); }} />
                    <textarea placeholder="住所・施設名など" value={bk.to} onChange={e => { ub("to", e.target.value); setErrors(p => ({ ...p, to: "" })); }} style={{ ...inp, minHeight: 56, resize: "vertical", borderColor: errors.to ? C.red : C.border }} />
                  </FF>
                </>
              )}

              {!isTaxi && (
                <FF label="ご依頼内容" required error={errors.workDetail}>
                  <textarea placeholder="例：スーパーで食材の買い物代行、安否確認の訪問 など" value={bk.workDetail} onChange={e => { ub("workDetail", e.target.value); setErrors(p => ({ ...p, workDetail: "" })); }} style={{ ...inp, minHeight: 70, resize: "vertical", borderColor: errors.workDetail ? C.red : C.border }} />
                </FF>
              )}

              <div style={{ marginTop: 12 }}><PriceLink /></div>
            </div>
          )}

          {/* 車椅子（介護タクシーのみ・タップで次へ） */}
          {curKey === "equip" && (
            <div style={card}>
              <ST icon="♿" title="車椅子は必要ですか？" />
              <div data-error={errors.wheelchair ? "true" : undefined}>
                <RG
                  options={[
                    { value: "利用なし", label: "利用なし" },
                    { value: "自分の車椅子を使用", label: "自分の車椅子を使用（持参）" },
                    { value: "普通型レンタル", label: "普通型をレンタル（日またぎ＋500円）" },
                    { value: "リクライニング型レンタル", label: "リクライニング型をレンタル（日またぎ＋700円）" },
                  ]}
                  value={bk.wheelchair}
                  onChange={v => { ub("wheelchair", v); setErrors(p => ({ ...p, wheelchair: "" })); autoNext(); }}
                />
                {errors.wheelchair && <div style={{ fontSize: 11, color: C.red, marginTop: 6 }}>⚠ {errors.wheelchair}</div>}
              </div>
            </div>
          )}

          {/* 介助の必要性（介護タクシーのみ・タップで次へ） */}
          {curKey === "care" && (
            <div style={card}>
              <ST icon="🤝" title="介助はどの程度必要ですか？" />
              <RG
                options={[
                  { value: "車の乗降介助程度", label: "車の乗降介助程度" },
                  { value: "身体介護等あり", label: "身体介護等あり（＋500円）" },
                ]}
                value={bk.careReq}
                onChange={v => { ub("careReq", v); autoNext(); }}
              />
            </div>
          )}

          {/* お客様情報（ご利用者・ご予約者・ご連絡先・お支払い） */}
          {curKey === "user" && (
            <>
              <div style={card}>
                <ST icon="👤" title="ご利用者について" />
                <FF label="ご利用者のお名前" required error={errors.name}>
                  <HistoryChips historyKey="names" history={history} setHistory={setHistory} currentValue={bk.name} label="よく使うお名前・前に入力したもの" onPick={v => { ub("name", v); setErrors(p => ({ ...p, name: "" })); }} />
                  <input type="text" placeholder="山田 太郎" value={bk.name} onChange={e => { ub("name", e.target.value); setErrors(p => ({ ...p, name: "" })); }} style={{ ...inp, borderColor: errors.name ? C.red : C.border }} />
                </FF>
                <FF label="ご利用に際しての注意事項（任意）">
                  <textarea placeholder="例：酸素ボンベ使用中、車椅子での乗降に時間がかかる、など" value={bk.careNotes} onChange={e => ub("careNotes", e.target.value)} style={{ ...inp, minHeight: 70, resize: "vertical" }} />
                </FF>
                <FF label="付き添いの人数">
                  <div style={{ display: "flex", gap: 6 }}>
                    {["1名", "2名（付き添い1名）", "3名（付き添い2名）"].map((p, i) => {
                      const active = bk.passengers === p;
                      return (
                        <button key={p} type="button" onClick={() => ub("passengers", p)} style={{ flex: 1, minWidth: 0, padding: "12px 4px", borderRadius: 8, cursor: "pointer", border: `2px solid ${active ? C.green : C.borderLight}`, background: active ? C.greenBg : C.cream }}>
                          <div style={{ fontSize: 14, fontWeight: 800, color: active ? C.green : C.text }}>{i === 0 ? "本人のみ" : `＋${i}名`}</div>
                          <div style={{ fontSize: 10, color: C.textLight, marginTop: 2 }}>{i === 0 ? "1名" : `計${i + 1}名`}</div>
                        </button>
                      );
                    })}
                  </div>
                  <div style={{ fontSize: 10, color: C.textLight, marginTop: 4 }}>ご利用者を含めた乗車人数です</div>
                </FF>
                {isTaxi && (
                  <FF label="目的地での付き添い・介助" required error={errors.destAssist}>
                    <RG
                      options={[
                        { value: "不要（送迎のみ）", label: "不要（送迎のみ）" },
                        { value: "必要（院内・施設内の付き添い）", label: "必要（院内・施設内の付き添い）" },
                      ]}
                      value={bk.destAssist}
                      onChange={v => { ub("destAssist", v); setErrors(p => ({ ...p, destAssist: "" })); }}
                    />
                    <div style={{ fontSize: 10, color: C.textLight, marginTop: 4 }}>受付や院内の移動をお手伝いするかどうかです</div>
                  </FF>
                )}
              </div>

              <div style={card}>
                <ST icon="🧑‍💼" title="ご予約者について" />
                <FF label="ご予約者の区分" required>
                  <RG
                    options={[
                      { value: "本人", label: "本人" },
                      { value: "家族・代理人", label: "家族・代理人" },
                      { value: "ソーシャルワーカー", label: "ソーシャルワーカー" },
                      { value: "ケアマネジャー", label: "ケアマネジャー" },
                      { value: "施設担当者", label: "施設担当者" },
                      { value: "ふじ介護タクシー", label: "ふじ介護タクシー" },
                      { value: "その他（本人以外）", label: "その他（本人以外）" },
                    ]}
                    value={bk.bookerType}
                    onChange={v => { ub("bookerType", v); setErrors(p => ({ ...p, bookerName: "" })); }}
                  />
                </FF>
                {bookerRequiresName && (
                  <>
                    {!isFujiKaigo && (
                      <FF label={bookerNameLabel} required error={errors.bookerName}>
                        <input type="text" placeholder={`${bookerNameLabel}を入力`} value={bk.bookerName} onChange={e => { ub("bookerName", e.target.value); setErrors(p => ({ ...p, bookerName: "" })); }} style={{ ...inp, borderColor: errors.bookerName ? C.red : C.border }} />
                      </FF>
                    )}
                    <FF label={bookerTelLabel}>
                      <div style={{ marginBottom: 6 }}>
                        <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: C.textMid, cursor: "pointer" }}>
                          <input type="checkbox" checked={bk.bookerTelSame} onChange={e => ub("bookerTelSame", e.target.checked)} style={{ width: 16, height: 16 }} />
                          利用者と同じ電話番号
                        </label>
                      </div>
                      {!bk.bookerTelSame && (
                        <input type="tel" placeholder={isFamilyBooker ? "ご家族の電話番号" : "ご担当者の電話番号"} value={bk.bookerTel} onChange={e => ub("bookerTel", e.target.value)} style={inp} />
                      )}
                    </FF>
                    {isFujiKaigo && (
                      <FF label="家族・病院担当者名">
                        <input type="text" placeholder="家族または病院担当者のお名前" value={bk.familyHospitalStaffName} onChange={e => ub("familyHospitalStaffName", e.target.value)} style={inp} />
                      </FF>
                    )}
                  </>
                )}
              </div>

              <div style={card}>
                <ST icon="📞" title="ご連絡先" />
                <FF label="電話番号" required error={errors.tel}>
                  <input type="tel" placeholder="090-1234-5678" value={bk.tel} onChange={e => { ub("tel", e.target.value); setErrors(p => ({ ...p, tel: "" })); }} style={{ ...inp, borderColor: errors.tel ? C.red : C.border }} />
                </FF>
                <FF label="メールアドレス">
                  <div style={{ fontSize: 12, color: C.blue, marginBottom: 6, padding: "6px 8px", background: C.blueBg, borderRadius: 6 }}>
                    📧 入力いただくと、予約完了後に確認メールをお送りします（任意）
                  </div>
                  <input type="email" placeholder="example@email.com" value={bk.email} onChange={e => ub("email", e.target.value)} style={inp} />
                </FF>
              </div>

              <div style={card}>
                <ST icon="💳" title="お支払い・備考" />
                <FF label="お支払い方法（複数選択可）" required error={errors.payments}>
                  {["現金", "タクシー券", "銀行振込", "請求書払い（法人）"].map(opt => {
                    const checked = (bk.payments || []).includes(opt);
                    return (
                      <label key={opt} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 12px", marginBottom: 6, background: checked ? "#ecfdf5" : "#f8fafc", border: `2px solid ${checked ? "#6ee7b7" : "#e2e8f0"}`, borderRadius: 10, cursor: "pointer" }}>
                        <div style={{ width: 20, height: 20, borderRadius: 4, background: checked ? "#10b981" : "white", border: `2px solid ${checked ? "#10b981" : "#cbd5e1"}`, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                          {checked && <svg width="12" height="12" viewBox="0 0 20 20" fill="white"><path fillRule="evenodd" d="M16.7 4.2a.75.75 0 01.1 1l-8 10.5a.75.75 0 01-1.1.1l-4.5-4.5a.75.75 0 011-1l3.9 3.9 7.5-9.8a.75.75 0 011-.2z"/></svg>}
                        </div>
                        <input type="checkbox" checked={checked} style={{ display: "none" }} onChange={e => {
                          const cur = bk.payments || [];
                          ub("payments", e.target.checked ? [...cur, opt] : cur.filter(x => x !== opt));
                          setErrors(p => ({ ...p, payments: "" }));
                        }} />
                        <span style={{ fontSize: 14, fontWeight: 600, color: checked ? "#065f46" : "#475569" }}>{opt}</span>
                      </label>
                    );
                  })}
                </FF>
                <FF label="備考・ご要望（任意）">
                  <textarea placeholder="何かあればご記入ください" value={bk.note} onChange={e => ub("note", e.target.value)} style={{ ...inp, minHeight: 70, resize: "vertical" }} />
                </FF>
              </div>

              <div style={{ ...card, background: C.cream, borderLeft: `4px solid ${C.orange}`, padding: "12px 14px" }}>
                <div style={{ fontSize: 13, color: C.textMid, lineHeight: 1.7 }}>
                  📞 <strong>ご予約のキャンセルは電話にて承ります。</strong>
                </div>
              </div>

              <PriceLink />
            </>
          )}

          {/* タップで進むステップでは、選び直しに戻ったときだけ「次へ」を出す */}
          {(!isAutoStep || autoStepValue) && (
            <div className="resv-sticky-footer">
              <button type="submit" style={bOrange}>{isLastStep ? "内容を確認する →" : "次へ進む →"}</button>
            </div>
          )}

          {Object.keys(errors).length > 0 && (
            <div style={{ ...card, background: C.redBg, borderColor: C.red + "40", borderLeft: `4px solid ${C.red}`, padding: "12px 14px", marginTop: 10 }}>
              <div style={{ fontSize: 13, fontWeight: 700, color: C.red, marginBottom: 4 }}>⚠ 入力内容をご確認ください</div>
              {Object.values(errors).map((e, i) => <div key={i} style={{ fontSize: 12, color: C.red }}>・{e}</div>)}
            </div>
          )}
        </form>
        <Footer />
      </div>
    );
  }

  // --- 空き時間検索 ---
  if (step === "search") {
    const monthStart = new Date(searchCalendarMonth.getFullYear(), searchCalendarMonth.getMonth(), 1);
    const leadingBlanks = monthStart.getDay();
    const totalDaysInMonth = new Date(searchCalendarMonth.getFullYear(), searchCalendarMonth.getMonth() + 1, 0).getDate();
    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
    const todayYmd = ymd(new Date());
    const searchDurLabel = formatDuration(parseInt(searchDurationHour, 10) * 60 + parseInt(searchDurationMinute, 10));
    const searchDateObj = new Date(`${searchDate}T00:00:00`);
    const searchDateLabel = `${searchDateObj.getMonth() + 1}月${searchDateObj.getDate()}日（${dn[searchDateObj.getDay()]}）`;

    return (
      <div style={{ maxWidth: 480, margin: "0 auto", padding: "0 0 30px", overflow: "hidden" }}>
        {draftAvailable && (
          <div style={{ padding: "8px 12px 0" }}>
            <div style={{ background: "#fef9c3", border: "1px solid #facc15", borderRadius: 10, padding: "10px 12px", marginBottom: 8 }}>
              <div style={{ fontSize: 13, fontWeight: 700, color: "#854d0e", marginBottom: 6 }}>📝 前回の入力途中のデータがあります</div>
              <div style={{ display: "flex", gap: 8 }}>
                <button onClick={restoreDraft} style={{ flex: 1, padding: "8px 12px", borderRadius: 8, fontSize: 12, fontWeight: 700, background: "#ca8a04", color: "white", border: "none", cursor: "pointer" }}>続きから再開する</button>
                <button onClick={discardDraft} style={{ flex: 1, padding: "8px 12px", borderRadius: 8, fontSize: 12, fontWeight: 700, background: "white", color: "#854d0e", border: "1px solid #facc15", cursor: "pointer" }}>新規で始める</button>
              </div>
            </div>
          </div>
        )}

        <div style={{ padding: "8px 12px 0" }}>
          <div style={{ background: C.orangeBg, border: `1px solid ${C.border}`, borderRadius: 10, padding: "10px 14px", marginBottom: 6 }}>
            <div style={{ fontSize: 15, fontWeight: 800, color: C.orange, marginBottom: 4 }}>📱 電話不要！3分でかんたん予約</div>
            <div style={{ fontSize: 15, color: C.textMid, lineHeight: 1.7 }}>
              ① 日時とご利用時間を選ぶ<br />
              ② 空き状況を確認<br />
              ③ お名前・行き先などを入力 → 予約完了！
            </div>
          </div>
        </div>

        <div style={{ padding: "0 12px" }}>
          <div style={card}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 4, marginBottom: 18, flexWrap: "wrap" }}>
              <span style={{ background: C.greenBg, color: C.green, fontWeight: 700, padding: "3px 8px", borderRadius: 10, fontSize: 10 }}>①ご希望日</span>
              <span style={{ color: C.border, fontSize: 11 }}>→</span>
              <span style={{ background: C.greenBg, color: C.green, fontWeight: 700, padding: "3px 8px", borderRadius: 10, fontSize: 10 }}>②開始時刻</span>
              <span style={{ color: C.border, fontSize: 11 }}>→</span>
              <span style={{ background: C.greenBg, color: C.green, fontWeight: 700, padding: "3px 8px", borderRadius: 10, fontSize: 10 }}>③ご利用時間</span>
              <span style={{ color: C.border, fontSize: 11 }}>→</span>
              <span style={{ background: C.orangeBg, color: C.orange, fontWeight: 700, padding: "3px 8px", borderRadius: 10, fontSize: 10 }}>④確認</span>
            </div>

            <ST icon="📅" title="①ご希望日" />
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
              <button type="button" onClick={() => setSearchCalendarMonth(m => new Date(m.getFullYear(), m.getMonth() - 1, 1))}
                style={{ width: 32, height: 32, borderRadius: "50%", border: `1px solid ${C.border}`, background: C.white, cursor: "pointer", fontSize: 12 }}>◀</button>
              <div style={{ fontSize: 15, fontWeight: 800, color: C.text }}>{searchCalendarMonth.getFullYear()}年{searchCalendarMonth.getMonth() + 1}月</div>
              <button type="button" onClick={() => setSearchCalendarMonth(m => new Date(m.getFullYear(), m.getMonth() + 1, 1))}
                style={{ width: 32, height: 32, borderRadius: "50%", border: `1px solid ${C.border}`, background: C.white, cursor: "pointer", fontSize: 12 }}>▶</button>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(7, minmax(0, 1fr))", gap: 4, textAlign: "center", fontSize: 11, marginBottom: 4 }}>
              {dn.map((d, i) => <div key={d} style={{ minWidth: 0, color: i === 0 ? C.pink : i === 6 ? C.blue : C.textLight, fontWeight: 700 }}>{d}</div>)}
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(7, minmax(0, 1fr))", gap: 4 }}>
              {Array.from({ length: leadingBlanks }).map((_, i) => <div key={`pad-${i}`} />)}
              {Array.from({ length: totalDaysInMonth }, (_, i) => i + 1).map(dayNum => {
                const dObj = new Date(searchCalendarMonth.getFullYear(), searchCalendarMonth.getMonth(), dayNum);
                const dayKey = ymd(dObj);
                const isPast = dObj < todayStart;
                const isToday = dayKey === todayYmd;
                const isSelected = dayKey === searchDate;
                const weekday = dObj.getDay();
                return (
                  <button key={dayKey} type="button" disabled={isPast}
                    onClick={() => { setSearchDate(dayKey); setAvailabilityResult(null); }}
                    style={{
                      aspectRatio: "1", width: "100%", minWidth: 0, padding: 0, borderRadius: 8, fontSize: 13, fontWeight: isSelected || isToday ? 800 : 600,
                      cursor: isPast ? "default" : "pointer",
                      border: `1.5px solid ${isSelected ? C.green : isToday ? C.green + "80" : C.borderLight}`,
                      background: isSelected ? C.green : isPast ? C.borderLight : C.white,
                      color: isSelected ? "#fff" : isPast ? "#bbb" : weekday === 0 ? C.pink : weekday === 6 ? C.blue : C.text,
                    }}>
                    {dayNum}
                  </button>
                );
              })}
            </div>

            <div style={{ borderTop: `1px solid ${C.borderLight}`, marginTop: 18, paddingTop: 18 }}>
              <ST icon="🕐" title="②開始時刻" />
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <select value={searchStartHour} onChange={e => { setSearchStartHour(e.target.value); setAvailabilityResult(null); }} style={inp}>
                  {SEARCH_HOUR_OPTIONS.map(h => <option key={h} value={h}>{h}時</option>)}
                </select>
                <select value={searchStartMinute} onChange={e => { setSearchStartMinute(e.target.value); setAvailabilityResult(null); }} style={inp}>
                  {SEARCH_MINUTE_OPTIONS.map(m => <option key={m} value={m}>{m}分</option>)}
                </select>
              </div>
            </div>

            <div style={{ borderTop: `1px solid ${C.borderLight}`, marginTop: 18, paddingTop: 18 }}>
              <ST icon="⏱" title="③ご利用時間" />
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <select value={searchDurationHour} onChange={e => { setSearchDurationHour(e.target.value); setAvailabilityResult(null); }} style={inp}>
                  {["0", "1", "2", "3", "4", "5"].map(h => <option key={h} value={h}>{h}時間</option>)}
                </select>
                <select value={searchDurationMinute} onChange={e => { setSearchDurationMinute(e.target.value); setAvailabilityResult(null); }} style={inp}>
                  {["0", "30"].map(m => <option key={m} value={m}>{m}分</option>)}
                </select>
              </div>
              <div style={{ fontSize: 11, color: C.textLight, marginTop: 6 }}>合計: {searchDurLabel}（最短30分〜）</div>
            </div>

            <div style={{ borderTop: `1px solid ${C.borderLight}`, marginTop: 18, paddingTop: 18 }}>
              <div style={{ fontSize: 11, color: C.textLight, fontWeight: 700, marginBottom: 8 }}>④ 上の内容で空きを確認します</div>
              <button type="button" onClick={() => checkAvailability()} disabled={checkingAvailability} style={{ ...bOrange, opacity: checkingAvailability ? 0.7 : 1, marginBottom: 0 }}>
                {checkingAvailability ? "確認中..." : "🔍 空きを確認する"}
              </button>
            </div>
          </div>

          {availabilityResult && (
            <div style={{ ...card, marginTop: 14 }}>
              {availabilityResult.available ? (
                <>
                  <div style={{ fontSize: 15, fontWeight: 800, color: C.green, marginBottom: 8 }}>✅ ご案内できます</div>
                  <div style={{ fontSize: 12, color: C.textMid, marginBottom: 14 }}>
                    {searchDateLabel} {searchStartHour}:{searchStartMinute}〜（{formatDuration(availabilityResult.checkedDurationMinutes)}）
                  </div>
                  <button type="button" onClick={proceedToForm} style={bGreen}>この日時で予約へ進む →</button>
                </>
              ) : (
                <>
                  <div style={{ fontSize: 13, fontWeight: 700, color: C.red, marginBottom: 8 }}>
                    {availabilityResult.reason === "past" ? "⚠ 過去の日時は選択できません" : "⚠ 申し訳ありません、この時間帯はご案内できません"}
                  </div>
                  {(() => {
                    const altBefore = (availabilityResult.alternatives && availabilityResult.alternatives.before) || [];
                    const altAfter = (availabilityResult.alternatives && availabilityResult.alternatives.after) || [];
                    if (altBefore.length === 0 && altAfter.length === 0) {
                      return <div style={{ fontSize: 12, color: C.textMid }}>恐れ入りますが、お電話にてご相談ください。</div>;
                    }
                    return (
                      <>
                        <div style={{ fontSize: 12, color: C.textMid, marginBottom: 8 }}>同じ日の他の時間はいかがですか？</div>
                        {altBefore.length > 0 && (
                          <div style={{ marginBottom: altAfter.length > 0 ? 10 : 0 }}>
                            <div style={{ fontSize: 11, color: C.textLight, fontWeight: 700, marginBottom: 4 }}>▲ 前の時間</div>
                            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                              {altBefore.map(t => (
                                <button key={t} type="button" onClick={() => { const [h, m] = t.split(":"); checkAvailability(h, m); }}
                                  style={{ padding: "10px 14px", borderRadius: 8, border: `1.5px solid ${C.green}`, background: C.greenBg, color: C.green, fontWeight: 700, fontSize: 13, cursor: "pointer" }}>
                                  {t}〜
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                        {altAfter.length > 0 && (
                          <div>
                            <div style={{ fontSize: 11, color: C.textLight, fontWeight: 700, marginBottom: 4 }}>▼ 後の時間</div>
                            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                              {altAfter.map(t => (
                                <button key={t} type="button" onClick={() => { const [h, m] = t.split(":"); checkAvailability(h, m); }}
                                  style={{ padding: "10px 14px", borderRadius: 8, border: `1.5px solid ${C.green}`, background: C.greenBg, color: C.green, fontWeight: 700, fontSize: 13, cursor: "pointer" }}>
                                  {t}〜
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </>
                    );
                  })()}
                </>
              )}
            </div>
          )}

          <PriceLink />
          <Link to="/" style={{ color: C.green, fontWeight: 700, fontSize: 12, textDecoration: "none", display: "block", textAlign: "center", padding: 8, marginTop: 10 }}>← メニューへ戻る</Link>
        </div>

        {manualInputTrigger}
        {manualInputModals}

        <Footer />
      </div>
    );
  }

  // --- カレンダー ---
  const now = new Date();
  const yearMonth = `${wd[0].getFullYear()}年${wd[0].getMonth() + 1}月`;
  const todayMs = new Date(new Date().setHours(0,0,0,0)).getTime();
  const showingToday = wd.some(d => new Date(d).setHours(0,0,0,0) === todayMs);
  const todayColIdx = wd.findIndex(d => new Date(d).setHours(0,0,0,0) === todayMs);
  const nowHourMinutes = now.getHours() * 60 + now.getMinutes();
  // 現在時刻に最も近い「以降」のスロットindex（自動スクロール用）
  const nowSlotIdx = showingToday
    ? Math.max(0, ts.findIndex(t => (t.h * 60 + t.m) >= nowHourMinutes))
    : -1;

  return (
    <div className="resv-cal-page">
      {draftAvailable && (
        <div style={{ padding: "8px 12px 0" }}>
          <div style={{ background: "#fef9c3", border: "1px solid #facc15", borderRadius: 10, padding: "10px 12px", marginBottom: 8 }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: "#854d0e", marginBottom: 6 }}>📝 前回の入力途中のデータがあります</div>
            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={restoreDraft} style={{ flex: 1, padding: "8px 12px", borderRadius: 8, fontSize: 12, fontWeight: 700, background: "#ca8a04", color: "white", border: "none", cursor: "pointer" }}>続きから再開する</button>
              <button onClick={discardDraft} style={{ flex: 1, padding: "8px 12px", borderRadius: 8, fontSize: 12, fontWeight: 700, background: "white", color: "#854d0e", border: "1px solid #facc15", cursor: "pointer" }}>新規で始める</button>
            </div>
          </div>
        </div>
      )}
      {fallbackNotice && (
        <div style={{ padding: "8px 12px 0" }}>
          <div style={{ background: "#fef2f2", border: "1px solid #fca5a5", borderRadius: 10, padding: "10px 12px", marginBottom: 8, fontSize: 12, color: "#991b1b", fontWeight: 700 }}>
            {fallbackNotice}
          </div>
        </div>
      )}
      <div style={{ padding: "8px 12px 0" }}>
        <div style={{ background: C.orangeBg, border: `1px solid ${C.border}`, borderRadius: 10, padding: "10px 14px", marginBottom: 6 }}>
          <div style={{ fontSize: 15, fontWeight: 800, color: C.orange, marginBottom: 4 }}>📱 電話不要！3分でかんたん予約</div>
          <div className="resv-steps" style={{ fontSize: 15, color: C.textMid, lineHeight: 1.7 }}>
            <span>① 空いている「<span style={{ color: "#e0004e", fontWeight: 700 }}>{"○"}</span>」をタップ</span><br />
            <span>② お名前・行き先・介助内容などを入力</span><br />
            <span>③ 内容確認 → 予約完了！</span>
          </div>
        </div>
      </div>

      <div id="resv-week-nav" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "6px 12px 0", gap: 6 }}>
        <button className="resv-week-btn" onClick={() => setWOff(p => Math.max(0, p - 1))} disabled={wOff <= 0}
          style={{ padding: "9px 14px", minHeight: 40, border: `1px solid ${wOff <= 0 ? "#ddd" : "#ccc"}`, borderRadius: 8, background: C.white, color: wOff <= 0 ? "#bbb" : C.text, fontSize: 12, fontWeight: 700, cursor: wOff <= 0 ? "default" : "pointer" }}>
          ＜ 前の週
        </button>
        {wOff > 0 && (
          <button className="resv-week-btn" onClick={() => setWOff(0)}
            style={{ padding: "9px 14px", minHeight: 40, border: `1px solid ${C.green}`, borderRadius: 8, background: C.greenBg, color: C.green, fontSize: 12, fontWeight: 800, cursor: "pointer" }}>
            ⌂ 今週へ
          </button>
        )}
        <button className="resv-week-btn" onClick={() => setWOff(p => p + 1)}
          style={{ padding: "9px 14px", minHeight: 40, border: "1px solid #ccc", borderRadius: 8, background: C.white, color: C.text, fontSize: 12, fontWeight: 700, cursor: "pointer" }}>
          次の週 ＞
        </button>
      </div>

      {loading ? (
        <div style={{ padding: "6px 6px 0" }}>
          {/* スケルトン */}
          <div style={{ display: "grid", gridTemplateColumns: "42px repeat(7, 1fr)", gap: 1, background: "var(--cal-line)", borderRadius: 10, overflow: "hidden" }}>
            {Array.from({ length: 8 * 8 }).map((_, i) => (
              <div key={i} style={{ background: "#f8f8f8", height: i < 8 ? 36 : 36, animation: "fadeIn 0.3s ease-out" }} />
            ))}
          </div>
          <div style={{ textAlign: "center", padding: "16px 0 0", color: C.textLight, fontSize: 12 }}>空き状況を読み込み中...</div>
        </div>
      ) : (
        <div className="resv-calendar-wrap" style={{ padding: "6px 6px 0" }}>
          <div className="resv-calendar-frame">
          <table className="resv-calendar-table" style={{ borderCollapse: "collapse", width: "100%", minWidth: 320, tableLayout: "fixed", fontSize: 11 }}>
            <colgroup>
              <col className="resv-col-time" />
              {wd.map((_, i) => <col key={i} />)}
              <col className="resv-col-time resv-time-r" />
            </colgroup>
            <thead>
              <tr>
                <th style={{ border: "1px solid var(--cal-line)", background: "var(--cal-month)", padding: 0 }} />
                <th colSpan={7} className="resv-month" style={{ border: "1px solid var(--cal-line)", background: "var(--cal-month)", padding: "0", fontWeight: 700, color: "var(--cal-text)" }}>{yearMonth}</th>
                <th className="resv-time-r" style={{ border: "1px solid var(--cal-line)", background: "var(--cal-month)", padding: 0 }} />
              </tr>
              <tr>
                <th className="resv-time-head" style={{ border: "1px solid var(--cal-line)", background: "var(--cal-head)", padding: "2px", color: "var(--cal-muted)", fontWeight: 600 }}>日時</th>
                {wd.map((d, i) => {
                  const dow = d.getDay();
                  const isSun = dow === 0, isSat = dow === 6;
                  const isToday = i === todayColIdx;
                  // 日付の行はホームページの薄い緑。土日は文字の色（青・赤）で見分ける
                  const baseBg = "var(--cal-head)";
                  const headerClass = isToday ? "resv-today-header" : "";
                  return (
                    <th key={i} className={headerClass} style={{ border: "1px solid var(--cal-line)", background: baseBg, padding: "2px 0", textAlign: "center" }}>
                      <div className="resv-date-num" style={{ lineHeight: 1.15, fontWeight: 700, color: isToday ? "#fff" : (isSun ? C.pink : isSat ? "#1a6bcc" : "var(--cal-text)") }}>{d.getDate()}</div>
                      <div className="resv-date-dow" style={{ lineHeight: 1.15, color: isToday ? "#fff" : (isSun ? C.pink : isSat ? "#1a6bcc" : "var(--cal-text)"), fontWeight: 600 }}>({dn[dow]})</div>
                    </th>
                  );
                })}
                <th className="resv-time-head resv-time-r" style={{ border: "1px solid var(--cal-line)", background: "var(--cal-head)", padding: "2px", color: "var(--cal-muted)", fontWeight: 600 }}>日時</th>
              </tr>
            </thead>
            <tbody>
              {ts.map((t, idx) => {
                const isNowRow = idx === nowSlotIdx;
                const isNight = t.h * 60 + t.m >= DAY_END_HOUR * 60;
                // 時刻のセル（左端と、パソコン幅では右端にも同じものを出す）。毎時ちょうどは太字、30分は細字（パソコン幅）
                const timeCell = right => (
                  <td className={`resv-time${t.m ? " resv-time-half" : ""}${right ? " resv-time-r" : ""}`} style={{ border: "1px solid var(--cal-line)", background: isNowRow ? "#fef3c7" : (isNight ? "#f5f3ff" : "var(--cal-side)"), padding: "0 2px", color: isNowRow ? "#92400e" : (isNight ? "#7c3aed" : "var(--cal-text)"), textAlign: "center" }}>
                    {t.h}:{t.m.toString().padStart(2, "0")}
                  </td>
                );
                return (
                  <tr key={idx} className={t.m === 0 ? "resv-hour-row" : undefined} ref={isNowRow ? el => {
                    if (!el || el.dataset.scrolled) return;
                    el.dataset.scrolled = '1';
                    // 表が画面に収まっていないときだけ動かす。
                    // 週の切り替えボタンごと入るならボタンを画面の上に。表だけなら入る画面では表の見出しを画面の上に。
                    // パソコン幅でどちらでも入らない（表が画面より高い）ときは、週の切り替えボタンが見える位置（ボタンを画面の上）にする。
                    // スマホは今まで通り（ボタンごと入らなければ表の見出しを画面の上）。
                    const table = el.closest('table');
                    if (!table) return;
                    const tableBox = table.getBoundingClientRect();
                    if (tableBox.bottom <= window.innerHeight) return;
                    const nav = document.getElementById('resv-week-nav');
                    const withNav = nav && tableBox.bottom - nav.getBoundingClientRect().top <= window.innerHeight;
                    const tooTallOnPC = window.matchMedia('(min-width:1024px)').matches && tableBox.height > window.innerHeight;
                    ((withNav || tooTallOnPC) && nav ? nav : table).scrollIntoView({ block: 'start', behavior: 'instant' });
                  } : null}>
                    {timeCell(false)}
                    {wd.map((d, i) => {
                      const sd = new Date(d); sd.setHours(t.h, t.m, 0, 0);
                      const isPast = sd < now;
                      const isBusy = isRangeBusy(busy, sd.getTime(), MIN_BOOKING_MIN);
                      const dow = d.getDay();
                      const baseBg = i === todayColIdx ? "var(--cal-today-col)" : (dow === 0 ? "#fff8fa" : dow === 6 ? "#f8fbff" : C.white);
                      if (isPast) {
                        return <td key={i} className="resv-past-cell resv-x" style={{ border: "1px solid var(--cal-line)", textAlign: "center" }} title="過去のため予約不可">×</td>;
                      }
                      if (isBusy) {
                        return <td key={i} className="resv-x" style={{ border: "1px solid var(--cal-line)", background: baseBg, textAlign: "center", color: "#ef4444", fontWeight: 700 }} title="他のご予約、または予定のあとの移動・準備の時間（1時間）と重なります">×</td>;
                      }
                      return (
                        <td key={i} style={{ border: "1px solid var(--cal-line)", background: baseBg, padding: 0, textAlign: "center" }}>
                          <button className="resv-slot-btn" onClick={() => { setSlot(sd.toISOString()); setSlotBase(sd.toISOString()); setDurationFromSearch(false); setDurationMinutes(0); setFormStep(0); setStep("form"); }} aria-label={`${d.getMonth()+1}月${d.getDate()}日 ${t.h}:${t.m.toString().padStart(2, "0")} の予約に進む`}>
                            ○
                          </button>
                        </td>
                      );
                    })}
                    {timeCell(true)}
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
        </div>
      )}

      <div style={{ padding: "8px 12px 0" }}>
        <button type="button" onClick={() => setLateOpen(v => !v)}
          style={{ width: "100%", padding: "11px 8px", borderRadius: 10, border: "2px solid #ddd6fe", background: lateOpen ? C.white : "#f5f3ff", color: "#6d28d9", fontSize: 14, fontWeight: 800, cursor: "pointer" }}>
          {lateOpen ? "▲ 18時以降の枠をしまう" : "🌙 18時以降の枠も見る（23時まで）▼"}
        </button>
        {lateOpen ? (
          // 18時以降の枠を開いているときは、目立つ枠で知らせる
          <div role="note" style={{ fontSize: 13, color: "#5b21b6", fontWeight: 800, textAlign: "center", background: "#f5f3ff", border: "1.5px solid #c4b5fd", borderRadius: 10, padding: "9px 10px", margin: "8px 0 10px", lineHeight: 1.5 }}>🌙 {NIGHT_FEE_NOTE}</div>
        ) : (
          <div className="resv-night-small" style={{ fontSize: 11, color: "#7c3aed", fontWeight: 700, textAlign: "center", margin: "6px 0 10px" }}>{NIGHT_FEE_NOTE}</div>
        )}
        <div className="resv-legend" style={{ fontSize: 10, color: C.textLight, marginBottom: 8, textAlign: "center", display: "flex", justifyContent: "center", gap: 10, flexWrap: "wrap" }}>
          <span><span style={{ color: C.pink, fontWeight: 700, fontSize: 14 }}>○</span> 予約可（タップ）</span>
          <span><span style={{ color: "#ef4444", fontWeight: 700, fontSize: 14 }}>×</span> 予約不可（予定のあと1時間は移動・準備）</span>
          <span><span style={{ color: "#c9c1b2", fontWeight: 700, fontSize: 14 }}>×</span> 過去</span>
        </div>
        <PriceLink />
        <Link to="/" style={{ color: C.green, fontWeight: 700, fontSize: 12, textDecoration: "none", display: "block", textAlign: "center", padding: 8, marginTop: 4 }}>← メニューへ戻る</Link>
      </div>

      {manualInputTrigger}
      {manualInputModals}

      <Footer />
    </div>
  );
}

// ============================================================
// ルーティング
// ============================================================
export default function App() {
  return (
    <BrowserRouter>
      <GlobalStyle />
      <Header />
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/price" element={<PriceCalculator />} />
        <Route path="/reserve" element={<ReservationSystem />} />
      </Routes>
      <Analytics />
    </BrowserRouter>
  );
}
