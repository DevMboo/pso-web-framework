<?php

// Router of the test upstream (php -S): records every request; /s/<status> answers that status (?ra=<value> adds Retry-After),
// /flip answers the status written in the "status" file (200 when absent).
declare(strict_types=1);

$dir = (string) getenv('PSO_TEST_SERVER_DIR');
$path = (string) parse_url((string) $_SERVER['REQUEST_URI'], PHP_URL_PATH);
$headers = array_change_key_case(getallheaders(), CASE_LOWER);
file_put_contents("{$dir}/requests.log", json_encode(['path' => $path, 'method' => $_SERVER['REQUEST_METHOD'], 'idempotencyKey' => $headers['idempotency-key'] ?? null]) . "\n",
    FILE_APPEND | LOCK_EX);
header('Content-Type: application/json');
if (preg_match('#^/s/(\d{3})$#D', $path, $m) === 1) {
    $status = (int) $m[1];
} elseif ($path === '/flip') {
    $status = (int) (trim((string) @file_get_contents("{$dir}/status")) ?: 200);
} else {
    $status = 404;
}
if (isset($_GET['ra'])) {
    header('Retry-After: ' . $_GET['ra']);
}
http_response_code($status);
echo json_encode(['status' => $status]);
