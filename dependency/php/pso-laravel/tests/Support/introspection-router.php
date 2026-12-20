<?php

// Router of the test introspection endpoint (php -S): records every request, answers by path, or for /introspect by the "mode" file.
declare(strict_types=1);

$dir = (string) getenv('PSO_TEST_SERVER_DIR');
$path = (string) parse_url((string) $_SERVER['REQUEST_URI'], PHP_URL_PATH);
$headers = array_change_key_case(getallheaders(), CASE_LOWER);
file_put_contents("{$dir}/requests.log", json_encode([
    'path' => $path, 'method' => $_SERVER['REQUEST_METHOD'], 'contentType' => $headers['content-type'] ?? null, 'accept' => $headers['accept'] ?? null,
    'authorization' => $headers['authorization'] ?? null, 'body' => file_get_contents('php://input'),
]) . "\n", FILE_APPEND | LOCK_EX);
$mode = $path === '/introspect' ? trim((string) @file_get_contents("{$dir}/mode")) : ltrim($path, '/');
header('Content-Type: application/json');
switch ($mode) {
    case 'active':
        echo '{"active":true,"client_id":"api"}';
        break;
    case 'active-same-sub':
        echo '{"active":true,"sub":"user-1"}';
        break;
    case 'active-other-sub':
        echo '{"active":true,"sub":"someone-else"}';
        break;
    case 'active-exp':
        echo json_encode(['active' => true, 'exp' => (int) ($_GET['exp'] ?? time() + 5)]);
        break;
    case 'inactive':
        echo '{"active":false}';
        break;
    case 'slow':
        usleep(1_500_000);
        echo '{"active":true}';
        break;
    case 'error':
        http_response_code(503);
        echo '{"active":true}';
        break;
    case 'unauthorized':
        http_response_code(401);
        echo '{"error":"invalid_client"}';
        break;
    case 'redirect':
        header('Location: /active', true, 302);
        break;
    case 'not-json':
        header('Content-Type: text/plain');
        echo 'active';
        break;
    case 'active-string':
        echo '{"active":"true"}';
        break;
    case 'no-active':
        echo '{"scope":"x"}';
        break;
    case 'big':
        echo '{"active":true,"pad":"' . str_repeat('x', 70_000) . '"}';
        break;
    default:
        http_response_code(404);
        echo '{}';
}
