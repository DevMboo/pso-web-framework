<?php

// Router of the test identity provider and upstream (php -S): records every request; /token answers by the "mode" file (a new access token
// svc-<n> per grant), every other path is the upstream and echoes the Authorization header it received.
declare(strict_types=1);

$dir = (string) getenv('PSO_TEST_SERVER_DIR');
$path = (string) parse_url((string) $_SERVER['REQUEST_URI'], PHP_URL_PATH);
$headers = array_change_key_case(getallheaders(), CASE_LOWER);
file_put_contents("{$dir}/requests.log", json_encode([
    'path' => $path, 'method' => $_SERVER['REQUEST_METHOD'], 'contentType' => $headers['content-type'] ?? null, 'accept' => $headers['accept'] ?? null,
    'authorization' => $headers['authorization'] ?? null, 'body' => file_get_contents('php://input'),
]) . "\n", FILE_APPEND | LOCK_EX);
header('Content-Type: application/json');
if ($path !== '/token') {
    echo json_encode(['upstream' => $path, 'authorization' => $headers['authorization'] ?? null]);
    return;
}
$issue = static function () use ($dir): string {
    $f = fopen("{$dir}/issued", 'c+');
    flock($f, LOCK_EX);
    $n = (int) stream_get_contents($f) + 1;
    ftruncate($f, 0);
    rewind($f);
    fwrite($f, (string) $n);
    flock($f, LOCK_UN);
    fclose($f);
    return "svc-{$n}";
};
$expires = trim((string) @file_get_contents("{$dir}/expires"));
$mode = trim((string) @file_get_contents("{$dir}/mode")) ?: 'ok';
switch ($mode) {
    case 'ok':
        $doc = ['access_token' => $issue(), 'token_type' => 'Bearer', 'issued_token_type' => 'urn:ietf:params:oauth:token-type:access_token'];
        if ($expires !== 'absent') {
            $doc['expires_in'] = $expires === '' ? 3600 : (int) $expires;
        }
        echo json_encode($doc);
        break;
    case 'lowercase-bearer':
        echo json_encode(['access_token' => $issue(), 'token_type' => 'bearer', 'expires_in' => 3600]);
        break;
    case 'n_a':
        echo json_encode(['access_token' => $issue(), 'token_type' => 'N_A', 'expires_in' => 3600]);
        break;
    case 'error':
        http_response_code(500);
        echo '{"error":"server_error","error_description":"do-not-log-this-description"}';
        break;
    case 'invalid-client':
        http_response_code(401);
        echo '{"error":"invalid_client","error_description":"do-not-log-this-description"}';
        break;
    case 'redirect':
        header('Location: /elsewhere', true, 302);
        break;
    case 'not-json':
        header('Content-Type: text/plain');
        echo 'token';
        break;
    case 'no-token':
        echo '{"token_type":"Bearer","expires_in":3600}';
        break;
    case 'bad-expires':
        echo json_encode(['access_token' => $issue(), 'token_type' => 'Bearer', 'expires_in' => -5]);
        break;
    case 'big':
        echo '{"access_token":"x","token_type":"Bearer","pad":"' . str_repeat('x', 70_000) . '"}';
        break;
    case 'slow':
        usleep(1_500_000);
        echo json_encode(['access_token' => 'late', 'token_type' => 'Bearer', 'expires_in' => 3600]);
        break;
    default:
        http_response_code(404);
        echo '{}';
}
