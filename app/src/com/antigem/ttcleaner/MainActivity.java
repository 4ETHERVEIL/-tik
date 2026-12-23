package com.antigem.ttcleaner;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.DialogInterface;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.view.View;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.Random;

/**
 * TT Cleaner
 *
 * Alur:
 * 1. WebView memuat halaman TikTok resmi (mobile web) dan pengguna login sendiri di sana.
 *    Aplikasi tidak memiliki form username/password dan tidak membaca kredensial.
 * 2. Setelah sesi terdeteksi, menu fitur terbuka: "Hapus Semua Suka" / "Hapus Semua Repost".
 * 3. Skrip (assets/ttcleaner.js) memanggil endpoint web internal TikTok dari dalam halaman
 *    yang sama (cookie sesi + tanda tangan request TikTok ikut terbawa), dengan jeda aman.
 * 4. Semua progres dikirim balik ke Java lewat bridge TTAndroid lalu ditampilkan di UI.
 */
public class MainActivity extends Activity {

    private static final String TAG = "TTCleaner";
    private static final String HOME_URL = "https://www.tiktok.com/";
    private static final String SEARCH_VERIFY_URL = "https://www.tiktok.com/search/video?q=tiktok";
    private static final long WATCHDOG_TIMEOUT_MS = 90_000L;
    private static final long COUNT_WATCHDOG_TIMEOUT_MS = 70_000L;

    private WebView webView;
    private ProgressBar webProgress;
    private TextView sessionDot;
    private TextView loginStatus;
    private TextView btnReload;

    private View dashboard;
    private TextView accountLabel;
    private TextView btnLogout;

    private View menuPanel;
    private View cardLikes;
    private View cardReposts;
    private TextView countSummary;
    private TextView btnRefreshCounts;
    private TextView likesCount;
    private TextView repostsCount;

    private View runPanel;
    private TextView runTitle;
    private TextView runStage;
    private ProgressBar runProgress;
    private TextView statOk;
    private TextView statFail;
    private TextView statRemain;
    private TextView runDetail;
    private Button btnStop;

    private View resultPanel;
    private TextView resultIcon;
    private TextView resultTitle;
    private TextView resultMessage;
    private TextView resultStats;
    private Button btnOpenTikTok;
    private Button btnBackMenu;

    private String jsLibrary = "";
    private String sessionProbeJs = "";

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Random random = new Random();

    private boolean loggedIn = false;
    private boolean verifyingMode = false;
    private boolean verifySessionOk = false;
    private boolean running = false;
    private boolean destroyed = false;

    private String accountSecUid = "";
    private String accountUsername = "";
    private String accountCsrf = "";

    private String runToken = "";
    private String runMode = "";
    private long lastRunEventAt = 0L;
    private int statRemovedVal = 0;
    private int statFailedVal = 0;
    private int statUnverifiedVal = 0;
    private boolean statRemainTruncated = false;
    private String statRemainVal = "–";

    // Deteksi jumlah Suka / Repost (read-only).
    private static class ModeCount {
        boolean known = false;
        boolean loading = false;
        boolean truncated = false;
        boolean safety = false;
        int count = 0;
        String error = "";

        void reset() {
            known = false;
            loading = false;
            truncated = false;
            safety = false;
            count = 0;
            error = "";
        }

        void startLoading() {
            known = false;
            loading = true;
            truncated = false;
            safety = false;
            count = 0;
            error = "";
        }

        void setProgress(int c) {
            loading = true;
            known = false;
            count = Math.max(0, c);
            error = "";
        }

        void setResult(int c, boolean trunc) {
            loading = false;
            known = true;
            safety = false;
            count = Math.max(0, c);
            truncated = trunc;
            error = "";
        }

        void setError(String msg, boolean isSafety) {
            loading = false;
            known = false;
            truncated = false;
            count = 0;
            safety = isSafety;
            error = msg == null ? "" : msg;
        }
    }

    private final ModeCount likesCountState = new ModeCount();
    private final ModeCount repostsCountState = new ModeCount();
    private boolean counting = false;
    private String countToken = "";
    private long lastCountEventAt = 0L;
    private boolean sessionRefreshDone = false;
    private boolean pendingVerifyRefresh = false;

    private final Runnable autoCountRunnable = new Runnable() {
        @Override
        public void run() {
            if (destroyed || !loggedIn || verifyingMode || running || counting) return;
            requestCounts(false);
        }
    };

    private final Runnable countWatchdog = new Runnable() {
        @Override
        public void run() {
            if (destroyed || !counting) return;
            if (SystemClock.uptimeMillis() - lastCountEventAt > COUNT_WATCHDOG_TIMEOUT_MS) {
                cancelCountingInternal();
                likesCountState.setError("Waktu deteksi jumlah habis.", false);
                repostsCountState.setError("Waktu deteksi jumlah habis.", false);
                updateCountUi();
                return;
            }
            handler.postDelayed(this, 5000);
        }
    };

    private final Runnable sessionPoll = new Runnable() {
        @Override
        public void run() {
            if (destroyed || loggedIn) return;
            checkSession();
            handler.postDelayed(this, 2500);
        }
    };

    private final Runnable watchdog = new Runnable() {
        @Override
        public void run() {
            if (destroyed || !running) return;
            if (SystemClock.uptimeMillis() - lastRunEventAt > WATCHDOG_TIMEOUT_MS) {
                resetRunningState();
                markRunModeCountUnknown();
                updateCountUi();
                String statsText = "Berhasil " + statRemovedVal + "  •  Gagal " + statFailedVal;
                showResultPanel(
                        "Proses Terhenti",
                        "Tidak ada respons dari halaman TikTok selama 90 detik. Halaman mungkin berpindah atau meminta verifikasi. Buka TikTok lalu coba lagi.",
                        "!",
                        R.drawable.bg_circle_amber,
                        R.color.amber,
                        statsText,
                        true
                );
                return;
            }
            handler.postDelayed(this, 5000);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        bindViews();
        jsLibrary = readAsset("ttcleaner.js");
        sessionProbeJs = readAsset("session_probe.js");
        setupListeners();
        setupWebView();
        updateCountUi();

        startSessionPolling(2500);
    }

    private void bindViews() {
        webView = findViewById(R.id.webView);
        webProgress = findViewById(R.id.webProgress);
        sessionDot = findViewById(R.id.sessionDot);
        loginStatus = findViewById(R.id.loginStatus);
        btnReload = findViewById(R.id.btnReload);

        dashboard = findViewById(R.id.dashboard);
        accountLabel = findViewById(R.id.accountLabel);
        btnLogout = findViewById(R.id.btnLogout);

        menuPanel = findViewById(R.id.menuPanel);
        cardLikes = findViewById(R.id.cardLikes);
        cardReposts = findViewById(R.id.cardReposts);
        countSummary = findViewById(R.id.countSummary);
        btnRefreshCounts = findViewById(R.id.btnRefreshCounts);
        likesCount = findViewById(R.id.likesCount);
        repostsCount = findViewById(R.id.repostsCount);

        runPanel = findViewById(R.id.runPanel);
        runTitle = findViewById(R.id.runTitle);
        runStage = findViewById(R.id.runStage);
        runProgress = findViewById(R.id.runProgress);
        statOk = findViewById(R.id.statOk);
        statFail = findViewById(R.id.statFail);
        statRemain = findViewById(R.id.statRemain);
        runDetail = findViewById(R.id.runDetail);
        btnStop = findViewById(R.id.btnStop);

        resultPanel = findViewById(R.id.resultPanel);
        resultIcon = findViewById(R.id.resultIcon);
        resultTitle = findViewById(R.id.resultTitle);
        resultMessage = findViewById(R.id.resultMessage);
        resultStats = findViewById(R.id.resultStats);
        btnOpenTikTok = findViewById(R.id.btnOpenTikTok);
        btnBackMenu = findViewById(R.id.btnBackMenu);
    }

    private void setupListeners() {
        cardLikes.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                confirmRun("likes");
            }
        });
        cardReposts.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                confirmRun("reposts");
            }
        });

        btnRefreshCounts.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (running || !loggedIn) return;
                requestCounts(true);
            }
        });

        btnStop.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                stopRun();
            }
        });

        btnBackMenu.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (running) return;
                resultPanel.setVisibility(View.GONE);
                runPanel.setVisibility(View.GONE);
                menuPanel.setVisibility(View.VISIBLE);
                updateCountUi();
                if (!counting && (!likesCountState.known || !repostsCountState.known)) {
                    scheduleAutoCount(250);
                }
            }
        });

        btnOpenTikTok.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                enterVerifyingMode();
            }
        });

        btnLogout.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (running) {
                    Toast.makeText(MainActivity.this, "Hentikan proses dulu sebelum keluar.", Toast.LENGTH_SHORT).show();
                    return;
                }
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("Keluar dari akun?")
                        .setMessage("Sesi login TikTok di aplikasi ini akan dihapus. Kamu perlu login ulang untuk memakai fitur.")
                        .setPositiveButton("Keluar", new DialogInterface.OnClickListener() {
                            @Override
                            public void onClick(DialogInterface dialog, int which) {
                                doLogout();
                            }
                        })
                        .setNegativeButton("Batal", null)
                        .show();
            }
        });

        btnReload.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (running) return;
                if (verifyingMode) {
                    if (!verifySessionOk) {
                        Toast.makeText(MainActivity.this,
                                "Sesi belum terdeteksi. Selesaikan verifikasi/login di halaman TikTok dulu.",
                                Toast.LENGTH_SHORT).show();
                        startSessionPolling(200);
                        return;
                    }
                    leaveVerifyingMode();
                    return;
                }
                sessionDot.setTextColor(getColor(R.color.amber));
                loginStatus.setText("Memuat ulang halaman TikTok...");
                webView.reload();
            }
        });
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void setupWebView() {
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setSupportMultipleWindows(false);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);

        // Samarkan penanda WebView agar TikTok menyajikan halaman mobile web biasa.
        try {
            String ua = s.getUserAgentString();
            if (ua != null) {
                ua = ua.replace("; wv", "").replace(" Version/4.0", "");
                ua = ua.replaceAll(" Build/[^;)]+", "");
                s.setUserAgentString(ua);
            }
        } catch (Exception e) {
            Log.w(TAG, "UA adjust", e);
        }

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(webView, true);

        webView.setBackgroundColor(getColor(R.color.bg));
        webView.addJavascriptInterface(new Bridge(), "TTAndroid");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri == null ? null : uri.getScheme();
                return !("https".equalsIgnoreCase(scheme) || "http".equalsIgnoreCase(scheme));
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                if (destroyed) return;
                webProgress.setVisibility(View.VISIBLE);
                if (counting) {
                    cancelCountingInternal();
                    likesCountState.reset();
                    repostsCountState.reset();
                    updateCountUi();
                }
                if (running) {
                    handleNavigationInterrupt();
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (destroyed) return;
                webProgress.setVisibility(View.GONE);
                if (loggedIn) {
                    silencePage();
                    sessionDot.setTextColor(getColor(R.color.green));
                    if (!verifyingMode) {
                        loginStatus.setText("Login terdeteksi.");
                    }
                    if (menuPanel.getVisibility() == View.VISIBLE) {
                        scheduleAutoCount(650);
                    }
                } else {
                    handler.removeCallbacks(sessionPoll);
                    handler.postDelayed(sessionPoll, 350);
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (destroyed) return;
                if (request != null && request.isForMainFrame()) {
                    webProgress.setVisibility(View.GONE);
                    if (!running && !loggedIn) {
                        sessionDot.setTextColor(getColor(R.color.danger));
                        loginStatus.setText("Gagal memuat halaman TikTok. Periksa koneksi internet lalu tekan Muat ulang.");
                    }
                }
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                if (destroyed) return;
                if (newProgress < 100) {
                    webProgress.setVisibility(View.VISIBLE);
                } else if (!running) {
                    webProgress.setVisibility(View.GONE);
                }
            }
        });

        webView.loadUrl(HOME_URL);
    }

    private boolean isWwwTikTok() {
        String url = webView.getUrl();
        if (url == null) return false;
        try {
            String host = Uri.parse(url).getHost();
            return "www.tiktok.com".equalsIgnoreCase(host) || "tiktok.com".equalsIgnoreCase(host);
        } catch (Exception e) {
            return false;
        }
    }

    private void startSessionPolling(long delayMs) {
        handler.removeCallbacks(sessionPoll);
        handler.postDelayed(sessionPoll, delayMs);
    }

    private void stopSessionPolling() {
        handler.removeCallbacks(sessionPoll);
    }

    private void checkSession() {
        if (destroyed || loggedIn) return;
        if (!isWwwTikTok()) return;
        if (sessionProbeJs == null || sessionProbeJs.isEmpty()) return;
        webView.evaluateJavascript(sessionProbeJs, null);
    }

    private void handleSessionResult(String payload) {
        try {
            JSONObject o = new JSONObject(payload == null ? "{}" : payload);
            boolean ok = o.optBoolean("ok", false);
            String secUid = o.optString("secUid", "");
            String source = o.optString("source", "");

            if (ok && !secUid.isEmpty()) {
                accountSecUid = secUid;
                String uname = o.optString("username", "");
                if (!uname.isEmpty()) accountUsername = uname;
                if ("context".equals(source)) sessionRefreshDone = true;
                String csrfFromCookie = readCsrfFromCookies();
                if (!csrfFromCookie.isEmpty()) accountCsrf = csrfFromCookie;
                else {
                    String csrf = o.optString("csrfToken", "");
                    if (!csrf.isEmpty()) accountCsrf = csrf;
                }

                if (verifyingMode) {
                    // Jangan langsung kembali ke menu; beri kesempatan pengguna menyelesaikan verifikasi.
                    verifySessionOk = true;
                    if ("context".equals(source)) {
                        sessionRefreshDone = true;
                        pendingVerifyRefresh = false;
                    } else if (!sessionRefreshDone) {
                        pendingVerifyRefresh = true;
                    }
                    sessionDot.setTextColor(getColor(R.color.green));
                    loginStatus.setText("Sesi TikTok terdeteksi. Selesaikan verifikasi di halaman TikTok, lalu tekan \"Kembali ke Menu\".");
                    return;
                }

                if (!loggedIn) {
                    loggedIn = true;
                    stopSessionPolling();
                    btnReload.setText("Muat ulang");
                    sessionDot.setTextColor(getColor(R.color.green));
                    loginStatus.setText("Login terdeteksi.");
                    // Login SPA bisa membuat hydration belum memuat user; segarkan homepage sekali
                    // agar ctx halaman + cookie segar, lalu deteksi jumlah dijalankan ulang.
                    boolean needRefresh = "account_info".equals(source) && !sessionRefreshDone;
                    showDashboard();
                    if (needRefresh) {
                        refreshHomeNow();
                    }
                    Toast.makeText(this, "Login berhasil. Fitur terbuka.", Toast.LENGTH_SHORT).show();
                } else {
                    updateAccountLabel();
                }
            } else if (!loggedIn) {
                verifySessionOk = false;
                sessionDot.setTextColor(getColor(R.color.amber));
                if (verifyingMode) {
                    loginStatus.setText("Sesi belum terdeteksi. Login dulu di halaman TikTok di atas, lalu tunggu hingga sesi terbaca.");
                } else {
                    loginStatus.setText("Belum login — silakan login di halaman TikTok di atas.");
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "Gagal membaca hasil sesi", e);
        }
    }

    private void showDashboard() {
        dashboard.setVisibility(View.VISIBLE);
        menuPanel.setVisibility(View.VISIBLE);
        runPanel.setVisibility(View.GONE);
        resultPanel.setVisibility(View.GONE);
        btnOpenTikTok.setVisibility(View.GONE);
        updateAccountLabel();
        updateCountUi();
        silencePage();
        scheduleAutoCount(800);
    }

    private void hideDashboard() {
        dashboard.setVisibility(View.GONE);
    }

    private void updateAccountLabel() {
        String who = accountUsername.isEmpty() ? "Akun TikTok" : "@" + accountUsername;
        accountLabel.setText(who + " • Terhubung");
    }

    private void silencePage() {
        if (destroyed) return;
        webView.evaluateJavascript(
                "(function(){try{var v=document.querySelectorAll('video');for(var i=0;i<v.length;i++){try{v[i].muted=true;v[i].pause();}catch(e){}}}catch(e){}})();",
                null
        );
    }

    private void doLogout() {
        cancelCountingInternal();
        handler.removeCallbacks(autoCountRunnable);
        loggedIn = false;
        verifyingMode = false;
        verifySessionOk = false;
        sessionRefreshDone = false;
        pendingVerifyRefresh = false;
        accountSecUid = "";
        accountUsername = "";
        accountCsrf = "";
        likesCountState.reset();
        repostsCountState.reset();
        updateCountUi();
        stopSessionPolling();
        hideDashboard();

        btnReload.setText("Muat ulang");
        sessionDot.setTextColor(getColor(R.color.amber));
        loginStatus.setText("Menghapus sesi login TikTok...");

        CookieManager cm = CookieManager.getInstance();
        cm.removeAllCookies(new ValueCallback<Boolean>() {
            @Override
            public void onReceiveValue(Boolean value) {
                cm.flush();
                handler.postDelayed(new Runnable() {
                    @Override
                    public void run() {
                        if (destroyed || loggedIn) return;
                        WebStorage.getInstance().deleteAllData();
                        webView.clearCache(true);
                        webView.clearHistory();
                        loginStatus.setText("Memuat halaman login TikTok...");
                        webView.loadUrl(HOME_URL);
                        startSessionPolling(3000);
                    }
                }, 150);
            }
        });
    }

    private void confirmRun(final String mode) {
        if (!loggedIn || running) return;
        boolean isLikes = "likes".equals(mode);
        String title = isLikes ? "Hapus semua Suka?" : "Hapus semua Repost?";
        ModeCount mc = isLikes ? likesCountState : repostsCountState;
        String countLine;
        if (mc.known) {
            countLine = "Terdeteksi: " + formatCount(mc.count) + (mc.truncated ? "+" : "") +
                    " item di tab " + (isLikes ? "Suka" : "Repost") + ".";
        } else if (mc.loading) {
            countLine = "Jumlah item masih dihitung. Kamu tetap bisa melanjutkan; aplikasi akan membaca daftar terbaru.";
        } else {
            countLine = "Jumlah item belum terdeteksi. Kamu tetap bisa melanjutkan; aplikasi akan membaca daftar terbaru.";
        }
        String msg = countLine + "\n\n" + (isLikes
                ? "Aplikasi akan melepas suka dari SEMUA video di tab Suka secara otomatis."
                : "Aplikasi akan menghapus SEMUA postingan ulang di tab Repost secara otomatis.")
                + "\n\nTindakan ini tidak bisa dibatalkan. Proses berjalan bertahap dengan jeda keamanan dan bisa dihentikan kapan saja. Lanjutkan?";

        new AlertDialog.Builder(this)
                .setTitle(title)
                .setMessage(msg)
                .setPositiveButton("Ya, Lanjutkan", new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        startRun(mode);
                    }
                })
                .setNegativeButton("Batal", null)
                .show();
    }

    private void startRun(String mode) {
        if (running || !loggedIn) return;
        if (jsLibrary == null || jsLibrary.isEmpty()) {
            Toast.makeText(this, "Skrip aplikasi tidak ditemukan.", Toast.LENGTH_SHORT).show();
            return;
        }

        cancelCountingInternal();
        handler.removeCallbacks(autoCountRunnable);
        runMode = mode;
        runToken = "run-" + System.currentTimeMillis() + "-" + Integer.toHexString(random.nextInt(0xFFFFFF));
        statRemovedVal = 0;
        statFailedVal = 0;
        statUnverifiedVal = 0;
        statRemainTruncated = false;
        statRemainVal = "–";
        running = true;
        lastRunEventAt = SystemClock.uptimeMillis();
        markRunModeCountUnknown();
        updateCountUi();

        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        menuPanel.setVisibility(View.GONE);
        resultPanel.setVisibility(View.GONE);
        runPanel.setVisibility(View.VISIBLE);
        runTitle.setText("likes".equals(mode) ? "Menghapus Semua Suka" : "Menghapus Semua Repost");
        runStage.setText("Menyiapkan...");
        runDetail.setText("");
        runProgress.setIndeterminate(true);
        btnStop.setEnabled(true);
        btnStop.setText("Hentikan");
        updateStatsUi();

        final String token = runToken;
        final String safeMode = mode;
        String optsJson = buildJsOpts();
        String startExpr = "(function(){try{return JSON.stringify(window.__TTCleaner.start('" + token + "','" + safeMode + "', " + optsJson + "));}catch(e){return JSON.stringify({ok:false,error:String(e)});}})();";
        String script = jsLibrary + "\n;" + startExpr;

        handler.removeCallbacks(watchdog);
        webView.evaluateJavascript(script, new ValueCallback<String>() {
            @Override
            public void onReceiveValue(String value) {
                if (destroyed || !running || !token.equals(runToken)) return;
                String decoded = decodeJsString(value);
                if (decoded == null) {
                    failRunStart("Gagal menjalankan skrip di halaman TikTok. Muat ulang halaman TikTok lalu coba lagi.");
                    return;
                }
                try {
                    JSONObject o = new JSONObject(decoded);
                    if (!o.optBoolean("ok", false)) {
                        failRunStart(o.optString("error", "Gagal memulai proses."));
                        return;
                    }
                } catch (Exception e) {
                    failRunStart("Respons skrip tidak valid.");
                    return;
                }
                lastRunEventAt = SystemClock.uptimeMillis();
                handler.removeCallbacks(watchdog);
                handler.postDelayed(watchdog, 5000);
            }
        });
    }

    private void failRunStart(String message) {
        if (!running) return;
        resetRunningState();
        markRunModeCountUnknown();
        updateCountUi();
        String statsText = "Berhasil 0  •  Gagal 0";
        showResultPanel("Gagal Memulai", message, "!", R.drawable.bg_circle_red, R.color.danger, statsText, true);
    }

    private void stopRun() {
        if (!running) return;
        btnStop.setEnabled(false);
        btnStop.setText("Menghentikan...");
        runStage.setText("Menghentikan proses...");
        final String tok = runToken;
        webView.evaluateJavascript(
                "(function(){try{if(window.__TTCleaner){window.__TTCleaner.stop();}return 'ok';}catch(e){return 'err';}})();",
                null
        );
        handler.postDelayed(new Runnable() {
            @Override
            public void run() {
                if (running && tok.equals(runToken)) {
                    // Skrip tidak merespons; paksa selesai di sisi UI.
                    finishRunUi(true, false, null, -1);
                }
            }
        }, 5000);
    }

    private void resetRunningState() {
        running = false;
        handler.removeCallbacks(watchdog);
        btnStop.setEnabled(true);
        btnStop.setText("Hentikan");
        if (getWindow() != null) {
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        }
    }

    private void updateStatsUi() {
        statOk.setText(String.valueOf(statRemovedVal));
        statFail.setText(String.valueOf(statFailedVal));
        statRemain.setText(statRemainVal);
    }

    private void finishRunUi(boolean stopped, boolean error, JSONObject err, int remaining) {
        if (!running) return;
        resetRunningState();
        markRunModeCountUnknown();
        updateCountUi();

        if (remaining >= 0) {
            statRemainVal = String.valueOf(remaining) + (statRemainTruncated ? "+" : "");
        }
        updateStatsUi();

        String statsText = "Berhasil " + statRemovedVal + "  •  Gagal " + statFailedVal +
                (remaining >= 0 ? "  •  Sisa " + remaining + (statRemainTruncated ? "+" : "") : "") +
                (statUnverifiedVal > 0 ? "  •  Belum diverifikasi " + statUnverifiedVal : "");

        if (error) {
            String msg = err != null ? err.optString("message", "Terjadi kesalahan.") : "Terjadi kesalahan.";
            boolean safety = err != null && err.optBoolean("safety", false);
            if (safety) {
                showResultPanel(
                        "Dihentikan untuk Keamanan",
                        msg + "\n\nTekan \"Buka TikTok / Verifikasi\" untuk membuka halaman TikTok dan menyelesaikan verifikasi atau login ulang. Setelah sesi terdeteksi, tekan \"Kembali ke Menu\".",
                        "!",
                        R.drawable.bg_circle_amber,
                        R.color.amber,
                        statsText,
                        true
                );
            } else {
                showResultPanel("Gagal", msg, "!", R.drawable.bg_circle_red, R.color.danger, statsText, true);
            }
            return;
        }

        // Setelah proses selesai/dihentikan, jumlah item di tab berubah: deteksi ulang di belakang layar.
        if (loggedIn) {
            scheduleAutoCount(900);
        }

        if (stopped) {
            showResultPanel(
                    "Dihentikan",
                    "Proses dihentikan. Item yang sudah terverifikasi terhapus tercatat di Berhasil; item yang belum diverifikasi belum dipastikan.",
                    "■",
                    R.drawable.bg_circle_amber,
                    R.color.amber,
                    statsText,
                    false
            );
        } else if (statRemovedVal == 0 && statFailedVal == 0 && statUnverifiedVal == 0 && remaining <= 0) {
            showResultPanel(
                    "Tidak Ada Item",
                    "Tidak ada item pada kategori ini yang perlu dihapus.",
                    "✓",
                    R.drawable.bg_circle_green,
                    R.color.green,
                    statsText,
                    false
            );
        } else if (statFailedVal > 0 || statUnverifiedVal > 0 || remaining > 0) {
            showResultPanel(
                    "Selesai Sebagian",
                    "Proses selesai, tetapi masih ada item yang belum terhapus (gagal atau tersisa). Kamu bisa mencoba lagi beberapa saat lagi.",
                    "!",
                    R.drawable.bg_circle_amber,
                    R.color.amber,
                    statsText,
                    false
            );
        } else {
            showResultPanel(
                    "Selesai",
                    "Semua item pada kategori ini sudah dihapus.",
                    "✓",
                    R.drawable.bg_circle_green,
                    R.color.green,
                    statsText,
                    false
            );
        }
    }

    private void showResultPanel(String title, String message, String iconText,
                                 int iconBgRes, int iconColorRes, String statsText, boolean showOpenTikTok) {
        resultIcon.setText(iconText);
        resultIcon.setBackgroundResource(iconBgRes);
        resultIcon.setTextColor(getColor(iconColorRes));
        resultTitle.setText(title);
        resultMessage.setText(message);
        resultStats.setText(statsText);
        btnOpenTikTok.setVisibility(showOpenTikTok ? View.VISIBLE : View.GONE);
        runPanel.setVisibility(View.GONE);
        resultPanel.setVisibility(View.VISIBLE);
    }

    private void handleNavigationInterrupt() {
        if (!running) return;
        resetRunningState();
        cancelCountingInternal();
        handler.removeCallbacks(autoCountRunnable);
        likesCountState.reset();
        repostsCountState.reset();
        markRunModeCountUnknown();
        updateCountUi();
        String statsText = "Berhasil " + statRemovedVal + "  •  Gagal " + statFailedVal +
                (statUnverifiedVal > 0 ? "  •  Belum diverifikasi " + statUnverifiedVal : "");
        showResultPanel(
                "Halaman Berpindah",
                "Proses terhenti karena halaman TikTok berpindah atau memuat ulang. Buka TikTok, pastikan masih login, lalu coba lagi.",
                "!",
                R.drawable.bg_circle_amber,
                R.color.amber,
                statsText,
                true
        );
    }

    private void enterVerifyingMode() {
        cancelCountingInternal();
        handler.removeCallbacks(autoCountRunnable);
        likesCountState.reset();
        repostsCountState.reset();
        updateCountUi();
        verifyingMode = true;
        verifySessionOk = false;
        pendingVerifyRefresh = false;
        loggedIn = false;
        stopSessionPolling();
        hideDashboard();
        btnReload.setText("Kembali ke Menu");
        sessionDot.setTextColor(getColor(R.color.amber));
        loginStatus.setText("Selesaikan verifikasi atau login di halaman TikTok. Setelah sesi terdeteksi, tekan \"Kembali ke Menu\".");
        // Membuka halaman pencarian biasanya memunculkan puzzle verifikasi TikTok bila akun sedang ditandai.
        webView.loadUrl(SEARCH_VERIFY_URL);
        startSessionPolling(1200);
    }

    private void leaveVerifyingMode() {
        verifyingMode = false;
        verifySessionOk = false;
        loggedIn = true;
        stopSessionPolling();
        btnReload.setText("Muat ulang");
        sessionDot.setTextColor(getColor(R.color.green));
        loginStatus.setText("Login terdeteksi.");
        boolean needRefresh = pendingVerifyRefresh && !sessionRefreshDone;
        pendingVerifyRefresh = false;
        showDashboard();
        if (needRefresh) {
            refreshHomeNow();
        }
    }

    private boolean isTrustedBridgeOrigin() {
        if (webView == null) return false;
        String url = webView.getUrl();
        if (url == null) return false;
        String host;
        try {
            host = Uri.parse(url).getHost();
        } catch (Exception e) {
            return false;
        }
        if (host == null) return false;
        host = host.toLowerCase(java.util.Locale.ROOT);
        return "tiktok.com".equals(host) || host.endsWith(".tiktok.com");
    }

    private void handleBridgeEvent(String token, String type, String payload) {
        // Hanya terima event dari halaman TikTok (bukan dari situs lain yang tidak sengaja terbuka).
        if (!isTrustedBridgeOrigin()) return;

        if ("session".equals(token) && "session".equals(type)) {
            handleSessionResult(payload);
            return;
        }

        if (token != null && !token.isEmpty() && token.equals(countToken)
                && type != null && type.startsWith("count_")) {
            lastCountEventAt = SystemClock.uptimeMillis();
            handleCountEvent(type, payload);
            return;
        }

        if (!running || token == null || !token.equals(runToken)) return;
        lastRunEventAt = SystemClock.uptimeMillis();

        try {
            JSONObject o = new JSONObject(payload == null ? "{}" : payload);
            if ("progress".equals(type)) {
                if (o.has("removed")) statRemovedVal = o.optInt("removed", statRemovedVal);
                if (o.has("failed")) statFailedVal = o.optInt("failed", statFailedVal);
                if (o.has("remaining")) {
                    int rem = o.optInt("remaining", -1);
                    if (rem >= 0) statRemainVal = String.valueOf(rem);
                }
                String msg = o.optString("message", "");
                if (!msg.isEmpty()) runStage.setText(msg);
                String detail = o.optString("detail", "");
                if (!detail.isEmpty()) runDetail.setText(detail);
                updateStatsUi();
            } else if ("finish".equals(type)) {
                statRemovedVal = o.optInt("removed", statRemovedVal);
                statFailedVal = o.optInt("failed", statFailedVal);
                statUnverifiedVal = o.optInt("unverified", 0);
                statRemainTruncated = o.optBoolean("remainingTruncated", false);
                int remaining = o.optInt("remaining", -1);
                boolean stopped = o.optBoolean("stopped", false);
                finishRunUi(stopped, false, null, remaining);
            } else if ("error".equals(type)) {
                statRemovedVal = o.optInt("removed", statRemovedVal);
                statFailedVal = o.optInt("failed", statFailedVal);
                statUnverifiedVal = o.optInt("unverified", 0);
                finishRunUi(false, true, o, -1);
            }
        } catch (Exception e) {
            Log.w(TAG, "Payload bridge tidak valid: " + payload, e);
        }
    }

    // ===== Deteksi jumlah Suka / Repost + helper sesi =====

    private void handleCountEvent(String type, String payload) {
        try {
            JSONObject o = new JSONObject(payload == null ? "{}" : payload);
            String mode = o.optString("mode", "");
            ModeCount st = "likes".equals(mode) ? likesCountState
                    : ("reposts".equals(mode) ? repostsCountState : null);

            if ("count_start".equals(type)) {
                if (st != null) st.startLoading();
                updateCountUi();
            } else if ("count_progress".equals(type)) {
                if (st != null) st.setProgress(o.optInt("count", st.count));
                updateCountUi();
            } else if ("count_result".equals(type)) {
                if (st != null) st.setResult(o.optInt("count", 0), o.optBoolean("truncated", false));
                updateCountUi();
            } else if ("count_fail".equals(type)) {
                if (st != null) st.setError(o.optString("message", "Gagal menghitung jumlah."), o.optBoolean("safety", false));
                updateCountUi();
            } else if ("count_finished".equals(type)) {
                finishCountingUi();
            }
        } catch (Exception e) {
            Log.w(TAG, "Payload count tidak valid: " + payload, e);
        }
    }

    private void finishCountingUi() {
        handler.removeCallbacks(countWatchdog);
        counting = false;
        countToken = "";
        updateCountUi();
    }

    private void failCountStart(String message) {
        handler.removeCallbacks(countWatchdog);
        counting = false;
        countToken = "";
        likesCountState.setError(message, false);
        repostsCountState.setError(message, false);
        updateCountUi();
    }

    private void cancelCountingInternal() {
        handler.removeCallbacks(countWatchdog);
        boolean wasCounting = counting;
        counting = false;
        countToken = "";
        if (wasCounting && !destroyed && webView != null) {
            webView.evaluateJavascript(
                    "(function(){try{if(window.__TTCleaner){window.__TTCleaner.cancelCount();}return 'ok';}catch(e){return 'err';}})();",
                    null
            );
        }
    }

    private void scheduleAutoCount(long delayMs) {
        handler.removeCallbacks(autoCountRunnable);
        if (destroyed || !loggedIn || verifyingMode || running) return;
        handler.postDelayed(autoCountRunnable, delayMs);
    }

    private void requestCounts(boolean force) {
        if (destroyed || !loggedIn || running || verifyingMode) return;
        if (jsLibrary == null || jsLibrary.isEmpty()) return;
        if (counting) {
            if (!force) return;
            cancelCountingInternal();
        }
        if (webView == null || !isWwwTikTok()) {
            likesCountState.setError("Halaman TikTok belum terbuka.", false);
            repostsCountState.setError("Halaman TikTok belum terbuka.", false);
            updateCountUi();
            return;
        }

        handler.removeCallbacks(autoCountRunnable);
        handler.removeCallbacks(countWatchdog);
        countToken = "count-" + System.currentTimeMillis() + "-" + Integer.toHexString(random.nextInt(0xFFFFFF));
        counting = true;
        lastCountEventAt = SystemClock.uptimeMillis();
        likesCountState.startLoading();
        repostsCountState.startLoading();
        updateCountUi();

        final String token = countToken;
        String optsJson = buildJsOpts();
        String startExpr = "(function(){try{return JSON.stringify(window.__TTCleaner.startCount('" + token + "', " + optsJson + "));}catch(e){return JSON.stringify({ok:false,error:String(e)});}})();";
        webView.evaluateJavascript(jsLibrary + "\n;" + startExpr, new ValueCallback<String>() {
            @Override
            public void onReceiveValue(String value) {
                if (destroyed || !counting || !token.equals(countToken)) return;
                String decoded = decodeJsString(value);
                if (decoded == null) {
                    failCountStart("Gagal memulai deteksi jumlah di halaman TikTok.");
                    return;
                }
                try {
                    JSONObject o = new JSONObject(decoded);
                    if (!o.optBoolean("ok", false)) {
                        failCountStart(o.optString("error", "Gagal memulai deteksi jumlah."));
                        return;
                    }
                } catch (Exception e) {
                    failCountStart("Respons skrip deteksi tidak valid.");
                    return;
                }
                lastCountEventAt = SystemClock.uptimeMillis();
                handler.removeCallbacks(countWatchdog);
                handler.postDelayed(countWatchdog, 5000);
            }
        });
    }

    private void markRunModeCountUnknown() {
        if ("likes".equals(runMode)) likesCountState.reset();
        else if ("reposts".equals(runMode)) repostsCountState.reset();
    }

    private void updateCountUi() {
        if (likesCount == null || repostsCount == null || countSummary == null || btnRefreshCounts == null) return;
        likesCount.setText(countLabel("Suka", likesCountState));
        repostsCount.setText(countLabel("Repost", repostsCountState));
        countSummary.setText(buildCountSummary());
        boolean enabled = loggedIn && !counting && !running;
        btnRefreshCounts.setEnabled(enabled);
        btnRefreshCounts.setAlpha(enabled ? 1f : 0.55f);
        btnRefreshCounts.setText(counting ? "Menghitung..." : "Deteksi Ulang");
    }

    private String countLabel(String label, ModeCount st) {
        if (st.loading) {
            if (st.count > 0) return label + ": " + formatCount(st.count) + " (menghitung...)";
            return label + ": menghitung...";
        }
        if (st.known) {
            return label + ": " + formatCount(st.count) + (st.truncated ? "+" : "");
        }
        if (st.error != null && !st.error.isEmpty()) return label + ": gagal dihitung";
        return label + ": belum dihitung";
    }

    private String summaryPart(String label, ModeCount st) {
        if (st.loading) {
            if (st.count > 0) return label + " " + formatCount(st.count) + " (menghitung...)";
            return label + " menghitung...";
        }
        if (st.known) return label + " " + formatCount(st.count) + (st.truncated ? "+" : "");
        if (st.error != null && !st.error.isEmpty()) return label + " gagal dihitung";
        return label + " belum dihitung";
    }

    private String buildCountSummary() {
        boolean anyKnown = likesCountState.known || repostsCountState.known;
        boolean anyLoading = likesCountState.loading || repostsCountState.loading;
        boolean anyError = !likesCountState.error.isEmpty() || !repostsCountState.error.isEmpty();
        if (counting) {
            if (!anyKnown && !anyLoading && !anyError) return "Menghitung jumlah Suka & Repost...";
            return summaryPart("Suka", likesCountState) + " • " + summaryPart("Repost", repostsCountState);
        }
        if (!anyKnown && !anyLoading && !anyError) return "Jumlah terdeteksi: belum dihitung";
        String body = summaryPart("Suka", likesCountState) + " • " + summaryPart("Repost", repostsCountState);
        if (anyKnown && !anyError && !anyLoading) return "Terdeteksi: " + body;
        boolean anySafety = (!likesCountState.error.isEmpty() && likesCountState.safety)
                || (!repostsCountState.error.isEmpty() && repostsCountState.safety);
        if (anyError && !anyKnown && anySafety) return body + " — deteksi dihentikan TikTok, tekan Deteksi Ulang";
        if (anyError) return body + " — tekan Deteksi Ulang";
        return body;
    }

    private String formatCount(int n) {
        return String.format(Locale.US, "%,d", Math.max(0, n)).replace(',', '.');
    }

    private String buildJsOpts() {
        String csrf = currentCsrf();
        return "{\"csrfToken\":" + JSONObject.quote(csrf == null ? "" : csrf) + "}";
    }

    private String currentCsrf() {
        String ck = readCsrfFromCookies();
        if (ck != null && !ck.isEmpty()) accountCsrf = ck;
        return accountCsrf == null ? "" : accountCsrf;
    }

    private String readCsrfFromCookies() {
        try {
            String cookies = CookieManager.getInstance().getCookie("https://www.tiktok.com");
            if (cookies == null || cookies.isEmpty()) return "";
            String[] parts = cookies.split(";");
            for (String part : parts) {
                String p = part.trim();
                int eq = p.indexOf('=');
                if (eq <= 0) continue;
                if ("tt_csrf_token".equals(p.substring(0, eq).trim())) {
                    String val = p.substring(eq + 1).trim();
                    try {
                        val = Uri.decode(val);
                    } catch (Exception ignored) {}
                    return val;
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "Gagal membaca cookie csrf", e);
        }
        return "";
    }

    private void refreshHomeNow() {
        sessionRefreshDone = true;
        cancelCountingInternal();
        handler.removeCallbacks(autoCountRunnable);
        likesCountState.reset();
        repostsCountState.reset();
        updateCountUi();
        if (destroyed || webView == null) return;
        sessionDot.setTextColor(getColor(R.color.amber));
        loginStatus.setText("Menyegarkan sesi TikTok...");
        webView.loadUrl(HOME_URL);
    }

    private String decodeJsString(String raw) {
        if (raw == null || "null".equals(raw)) return null;
        try {
            Object v = new JSONTokener(raw).nextValue();
            if (v instanceof String) return (String) v;
            return String.valueOf(v);
        } catch (Exception e) {
            return raw;
        }
    }

    private String readAsset(String name) {
        InputStream in = null;
        try {
            in = getAssets().open(name);
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) != -1) {
                out.write(buf, 0, n);
            }
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        } catch (Exception e) {
            Log.e(TAG, "Gagal membaca asset " + name, e);
            return "";
        } finally {
            if (in != null) {
                try {
                    in.close();
                } catch (Exception ignored) {}
            }
        }
    }

    private class Bridge {
        @JavascriptInterface
        public void onEvent(final String token, final String type, final String payload) {
            handler.post(new Runnable() {
                @Override
                public void run() {
                    if (!destroyed) {
                        handleBridgeEvent(token, type, payload);
                    }
                }
            });
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) {
            webView.onResume();
            webView.resumeTimers();
        }
        if (!loggedIn) {
            startSessionPolling(600);
        }
    }

    @Override
    protected void onPause() {
        if (webView != null) {
            if (!running) {
                webView.onPause();
            }
            try {
                CookieManager.getInstance().flush();
            } catch (Exception ignored) {}
        }
        super.onPause();
    }

    @Override
    public void onBackPressed() {
        if (running) {
            Toast.makeText(this, "Proses sedang berjalan. Tekan Hentikan dulu.", Toast.LENGTH_SHORT).show();
            return;
        }
        if (dashboard.getVisibility() == View.VISIBLE) {
            if (resultPanel.getVisibility() == View.VISIBLE) {
                resultPanel.setVisibility(View.GONE);
                runPanel.setVisibility(View.GONE);
                menuPanel.setVisibility(View.VISIBLE);
                return;
            }
            super.onBackPressed();
            return;
        }
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        destroyed = true;
        handler.removeCallbacksAndMessages(null);
        if (webView != null) {
            try {
                webView.removeJavascriptInterface("TTAndroid");
                webView.stopLoading();
                webView.setWebViewClient(new WebViewClient());
                webView.destroy();
            } catch (Exception ignored) {}
            webView = null;
        }
        super.onDestroy();
    }
}
