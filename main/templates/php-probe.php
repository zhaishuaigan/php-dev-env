<?php
$checks = [
    'PHP 版本' => PHP_VERSION,
    '运行方式' => PHP_SAPI,
    '主线程时区' => date_default_timezone_get(),
    '服务器时间' => date('Y-m-d H:i:s'),
    '内存限制' => ini_get('memory_limit'),
    '上传大小限制' => ini_get('upload_max_filesize'),
    'POST 大小限制' => ini_get('post_max_size'),
    '最长执行时间' => ini_get('max_execution_time') . ' 秒',
    '当前主机' => isset($_SERVER['HTTP_HOST']) ? $_SERVER['HTTP_HOST'] : '-',
    '服务器软件' => isset($_SERVER['SERVER_SOFTWARE']) ? $_SERVER['SERVER_SOFTWARE'] : '-'
];
$extensions = ['mysqli', 'pdo_mysql', 'mbstring', 'curl', 'openssl', 'intl', 'redis', 'gd'];
?>
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PHP 环境探针</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    background: linear-gradient(135deg, #0f172a, #1e293b); color: #e2e8f0;
    font-family: "Segoe UI", "Microsoft YaHei", sans-serif; padding: 32px 16px; }
  .panel { width: min(760px, 100%); background: rgba(15, 23, 42, .72); border: 1px solid rgba(148, 163, 184, .25);
    border-radius: 18px; padding: 32px; box-shadow: 0 24px 60px rgba(0, 0, 0, .35); }
  .badge { display: inline-block; padding: 5px 12px; border-radius: 999px; font-size: 12px; font-weight: 700;
    letter-spacing: .08em; color: #7dd3fc; background: rgba(56, 189, 248, .14); border: 1px solid rgba(56, 189, 248, .35); }
  h1 { margin: 16px 0 6px; font-size: 30px; }
  .sub { margin: 0 0 26px; color: #94a3b8; font-size: 14px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; }
  .item { padding: 14px 16px; border-radius: 12px; background: rgba(30, 41, 59, .75);
    border: 1px solid rgba(148, 163, 184, .16); }
  .item span { display: block; color: #94a3b8; font-size: 12px; margin-bottom: 6px; }
  .item strong { font-size: 15px; color: #f8fafc; word-break: break-all; }
  h2 { margin: 28px 0 12px; font-size: 16px; color: #cbd5e1; }
  .pills { display: flex; flex-wrap: wrap; gap: 8px; }
  .pill { padding: 6px 11px; border-radius: 999px; font-size: 12px; }
  .pill.ok { color: #86efac; background: rgba(34, 197, 94, .14); border: 1px solid rgba(34, 197, 94, .35); }
  .pill.off { color: #fca5a5; background: rgba(239, 68, 68, .12); border: 1px solid rgba(239, 68, 68, .3); }
  .foot { margin: 26px 0 0; color: #94a3b8; font-size: 13px; }
  .foot a { color: #7dd3fc; text-decoration: none; }
  .foot a:hover { text-decoration: underline; }
  .phpinfo { margin-top: 24px; padding: 16px; border-radius: 12px; background: #fff; color: #111; }
</style>
</head>
<body>
  <?php if (!isset($_GET['info'])): ?>
  <main class="panel">
    <span class="badge">PHP INTEGRATED ENVIRONMENT</span>
    <h1>PHP 环境探针</h1>
    <p class="sub">数据目录初始化时自动创建 · 访问 http://localhost/ 即可查看当前运行环境</p>
    <div class="grid">
      <?php foreach ($checks as $label => $value): ?>
      <div class="item"><span><?php echo htmlspecialchars($label, ENT_QUOTES, 'UTF-8'); ?></span><strong><?php echo htmlspecialchars((string)$value, ENT_QUOTES, 'UTF-8'); ?></strong></div>
      <?php endforeach; ?>
    </div>
    <h2>常用扩展</h2>
    <div class="pills">
      <?php foreach ($extensions as $extension): $loaded = extension_loaded($extension); ?>
      <span class="pill <?php echo $loaded ? 'ok' : 'off'; ?>"><?php echo $extension; ?> · <?php echo $loaded ? '已启用' : '未启用'; ?></span>
      <?php endforeach; ?>
    </div>
    <p class="foot"><a href="?info=1">查看完整 phpinfo()</a> · 此页面由 PHP集成开发环境 自动生成</p>
  </main>
  <?php endif; ?>
  <?php if (isset($_GET['info'])): ?>
  <section class="phpinfo"><?php phpinfo(); ?></section>
  <?php endif; ?>
</body>
</html>
