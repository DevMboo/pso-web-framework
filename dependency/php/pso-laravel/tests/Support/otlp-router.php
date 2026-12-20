<?php

// Router of the test OTLP receiver (php -S): records every request (path, content type, body) as one JSON line, answers 200 {}.
declare(strict_types=1);

$dir = (string) getenv('PSO_TEST_SERVER_DIR');
$headers = array_change_key_case(getallheaders(), CASE_LOWER);
file_put_contents("{$dir}/requests.log", json_encode(['path' => (string) parse_url((string) $_SERVER['REQUEST_URI'], PHP_URL_PATH), 'method' => $_SERVER['REQUEST_METHOD'],
    'contentType' => $headers['content-type'] ?? null, 'apiKey' => $headers['x-api-key'] ?? null, 'body' => base64_encode((string) file_get_contents('php://input'))]) . "\n",
    FILE_APPEND | LOCK_EX);
header('Content-Type: application/json');
echo '{}';
