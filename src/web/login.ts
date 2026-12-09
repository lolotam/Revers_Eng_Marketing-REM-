// Dedicated single-user login page rendered when REM_AUTH_PASSWORD (or REM_WEB_PASSWORD) is set.
export const LOGIN_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · WaleedRadar</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
:root {
  --bg: #f7f7f5;
  --surface: #ffffff;
  --border: #e4e4df;
  --text: #171717;
  --muted: #6b6b66;
  --accent: #ff4f00;
  --accent-soft: #fff0e8;
  --err: #b91c1c;
  --shadow: 0 1px 2px rgba(0,0,0,.04), 0 16px 40px -16px rgba(0,0,0,.14);
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d0d0c;
    --surface: #161615;
    --border: #2a2a27;
    --text: #ededea;
    --muted: #a3a39d;
    --accent: #ff6a24;
    --accent-soft: #2a1608;
    --err: #f87171;
    --shadow: 0 1px 2px rgba(0,0,0,.35), 0 16px 40px -16px rgba(0,0,0,.65);
  }
}
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body {
  background: var(--bg);
  color: var(--text);
  font: 15px/1.55 Geist, ui-sans-serif, system-ui, -apple-system, sans-serif;
  display: grid;
  place-items: center;
  padding: 20px;
  -webkit-font-smoothing: antialiased;
}
.card {
  width: 100%;
  max-width: 400px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 18px;
  padding: 28px;
  box-shadow: var(--shadow);
}
.brand { display: flex; align-items: center; gap: 10px; font-weight: 650; margin-bottom: 18px; }
.mark { width: 30px; height: 30px; flex: none; display: block; }
h1 { margin: 0 0 6px; font-size: 22px; letter-spacing: -0.5px; }
p { margin: 0 0 22px; color: var(--muted); font-size: 14px; }
label { display: block; font-size: 13px; font-weight: 550; margin-bottom: 6px; }
input {
  width: 100%; height: 42px; padding: 0 12px;
  border-radius: 10px; border: 1px solid var(--border);
  background: var(--bg); color: var(--text); font: inherit; outline: none;
  margin-bottom: 14px;
}
input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
button {
  width: 100%; height: 44px; margin-top: 6px;
  border: 0; border-radius: 11px;
  background: var(--text); color: var(--bg);
  font: inherit; font-weight: 600; cursor: pointer;
}
button:disabled { opacity: .5; cursor: default; }
.err {
  margin: 0 0 14px; padding: 10px 12px; border-radius: 10px;
  background: color-mix(in srgb, var(--err) 12%, transparent);
  color: var(--err); font-size: 13px; display: none;
}
.err.show { display: block; }
</style>
</head>
<body>
<main class="card">
  <div class="brand"><svg class="mark" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none"><rect width="32" height="32" rx="8" fill="#171717"/><circle cx="16" cy="16" r="10.5" stroke="#ff4f00" stroke-opacity="0.34" stroke-width="1.5"/><circle cx="16" cy="16" r="6" stroke="#ff4f00" stroke-opacity="0.62" stroke-width="1.5"/><path d="M16 16L23.5 8.5" stroke="#ff4f00" stroke-width="2.1" stroke-linecap="round"/><circle cx="16" cy="16" r="2.2" fill="#ff4f00"/><circle cx="22.2" cy="9.8" r="2.1" fill="#ff6a24"/></svg> WaleedRadar · Private Studio</div>
  <h1>Sign in</h1>
  <p>Enter your credentials to access saved marketing reports and run new teardowns.</p>
  <div class="err" id="err"></div>
  <form id="loginForm">
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="username" required autofocus>
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required>
    <button id="submitBtn" type="submit">Sign in</button>
  </form>
</main>
<script>
const form = document.getElementById("loginForm");
const err = document.getElementById("err");
const btn = document.getElementById("submitBtn");
form.addEventListener("submit", async e => {
  e.preventDefault();
  err.classList.remove("show");
  btn.disabled = true;
  try {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: document.getElementById("email").value,
        password: document.getElementById("password").value,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Invalid credentials");
    location.replace("/");
  } catch (ex) {
    err.textContent = ex instanceof Error ? ex.message : String(ex);
    err.classList.add("show");
    btn.disabled = false;
  }
});
</script>
</body>
</html>`;
