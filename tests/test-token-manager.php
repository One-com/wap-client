<?php
/**
 * Standalone unit tests for TokenManager GRND lifecycle hardening (WPIN-8670).
 *
 * No PHPUnit dependency — run directly:
 *     php tests/test-token-manager.php
 *
 * Exits 0 when all assertions pass, 1 otherwise. Covers the ticket's matrix:
 * valid token, wrong alg, wrong jti tag, missing exp, malformed structure,
 * expiring-soon refresh, force refresh, no-cache-on-invalid, issuer expiry
 * bounding, and App Password rotation ↔ GRND cache coupling.
 *
 * @package GroupOne\WapClient\Tests
 */

declare(strict_types=1);

error_reporting(E_ALL);

// -----------------------------------------------------------------------------
// Minimal WordPress shims — just enough to load and exercise the classes.
// -----------------------------------------------------------------------------

define('ABSPATH', '/');
require __DIR__ . '/fixtures/app-password-shims.php';
define('WAP_CLIENT_DEV_MODE', true); // Skip the HTTPS requirement in AppPasswordManager.
define('HOUR_IN_SECONDS', 3600);
define('MINUTE_IN_SECONDS', 60);

$GLOBALS['wap_test_transients']       = [];
$GLOBALS['wap_test_user_meta']        = [];
$GLOBALS['wap_test_application_pws']  = [];

function get_transient(string $key)
{
    $row = $GLOBALS['wap_test_transients'][$key] ?? null;
    if ($row === null) {
        return false;
    }
    if ($row['expires'] !== 0 && $row['expires'] <= time()) {
        unset($GLOBALS['wap_test_transients'][$key]);
        return false;
    }
    return $row['value'];
}

function set_transient(string $key, $value, int $ttl = 0): bool
{
    $GLOBALS['wap_test_transients'][$key] = [
        'value'   => $value,
        'expires' => $ttl > 0 ? time() + $ttl : 0,
    ];
    return true;
}

function delete_transient(string $key): bool
{
    unset($GLOBALS['wap_test_transients'][$key]);
    return true;
}

function get_user_meta(int $user_id, string $key, bool $single = false)
{
    return $GLOBALS['wap_test_user_meta'][$user_id][$key] ?? '';
}

function update_user_meta(int $user_id, string $key, $value): bool
{
    $GLOBALS['wap_test_user_meta'][$user_id][$key] = $value;
    return true;
}

function delete_user_meta(int $user_id, string $key): bool
{
    unset($GLOBALS['wap_test_user_meta'][$user_id][$key]);
    return true;
}

function sanitize_key(string $key): string
{
    return preg_replace('/[^a-z0-9_\-]/', '', strtolower($key));
}

// ConsentGate reads through this — plain pass-through unless a host hooks wap_client_consent_granted.
function apply_filters(string $hook, $value)
{
    return $value;
}

// Nothing to report as "still live" here — see wap_test_seed_password() below.
function wp_get_application_passwords(int $user_id): array
{
    return [];
}

// AppPasswordGuard::current_item() prefers this class; seeded directly by
// tests that need should_rotate()/is_expired() to see a real "created" timestamp.
class WP_Application_Passwords
{
    public static function get_user_application_passwords(int $user_id): array
    {
        return $GLOBALS['wap_test_application_pws'][$user_id] ?? [];
    }

    public static function delete_application_password(int $user_id, string $uuid): bool
    {
        $GLOBALS['wap_test_deleted_pws'][] = $uuid;
        $GLOBALS['wap_test_application_pws'][$user_id] = array_values(array_filter(
            $GLOBALS['wap_test_application_pws'][$user_id] ?? [],
            static fn(array $p): bool => $p['uuid'] !== $uuid
        ));
        return true;
    }

    public static function get_user_application_password(int $user_id, string $uuid): ?array
    {
        foreach ($GLOBALS['wap_test_application_pws'][$user_id] ?? [] as $item) {
            if ($item['uuid'] === $uuid) {
                return $item;
            }
        }
        return null;
    }
}

function wap_test_seed_password(int $user_id, string $uuid, int $created): void
{
    $GLOBALS['wap_test_application_pws'][$user_id][] = ['uuid' => $uuid, 'created' => $created];
}

function sanitize_text_field($str)
{
    return trim((string) $str);
}

function __(string $text, string $domain = 'default'): string
{
    return $text;
}

function is_wp_error($thing): bool
{
    return $thing instanceof WP_Error;
}

class WP_Error
{
    private string $code;
    private $data;
    private string $message;

    public function __construct(string $code = '', string $message = '', $data = null)
    {
        $this->code    = $code;
        $this->data    = $data;
        $this->message = $message;
    }

    public function get_error_code(): string
    {
        return $this->code;
    }

    public function get_error_message(): string
    {
        return $this->message;
    }

    public function get_error_data()
    {
        return $this->data;
    }
}

class WP_REST_Request
{
    public string $method;
    public string $route;

    public function __construct(string $method, string $route)
    {
        $this->method = $method;
        $this->route  = $route;
    }

    public function set_body_params(array $params): void
    {
    }
}

class WapTestRestResponse
{
    private array $data;

    public function __construct(array $data)
    {
        $this->data = $data;
    }

    public function is_error(): bool
    {
        return false;
    }

    public function get_data(): array
    {
        return $this->data;
    }
}

function rest_do_request(WP_REST_Request $request)
{
    if ($request->method === 'POST') {
        return new WapTestRestResponse([
            'password' => 'fresh-app-password',
            'uuid'     => 'uuid-' . substr(md5($request->route), 0, 8),
        ]);
    }
    return new WapTestRestResponse([]); // DELETE — revocation always "succeeds".
}

// In-memory $wpdb for AppPasswordLock and the uuid meta scans (tests/fixtures/app-password-shims.php).
$GLOBALS['wpdb'] = new WapTestAppPasswordWpdb('wap_test_user_meta');

require __DIR__ . '/../includes/class-app-password-lock.php';
require __DIR__ . '/../includes/class-grnd-provider.php';
require __DIR__ . '/../includes/class-app-password-guard.php';
require __DIR__ . '/../includes/class-grnd-backoff.php';
require __DIR__ . '/../includes/class-token-manager.php';
require __DIR__ . '/../includes/class-consent-gate.php';
require __DIR__ . '/../includes/class-app-password-manager.php';

use GroupOne\WapClient\GrndProviderInterface;
use GroupOne\WapClient\TokenManager;
use GroupOne\WapClient\AppPasswordManager;
use GroupOne\WapClient\AppPasswordGuard;

// -----------------------------------------------------------------------------
// Test helpers
// -----------------------------------------------------------------------------

$failures = 0;

function check(string $name, bool $condition): void
{
    global $failures;
    if ($condition) {
        echo "  ok  {$name}\n";
    } else {
        $failures++;
        echo "FAIL  {$name}\n";
    }
}

function b64url(string $data): string
{
    return rtrim(strtr(base64_encode($data), '+/', '-_'), '=');
}

/**
 * Build an unsigned-but-well-formed JWT. Pass null to drop a claim.
 */
function make_grnd(array $header_over = [], array $payload_over = []): string
{
    $header  = array_merge(['alg' => 'EdDSA', 'typ' => 'JWT'], $header_over);
    $payload = array_merge([
        'sub' => 'grn:2@g1:rankmath:rankmath-com:user/1234',
        'iss' => 'grn:2@g1:rankmath:rankmath-com:',
        'jti' => 'grn:2@int:grnd::wap/nonce-' . bin2hex(random_bytes(4)),
        'exp' => time() + 3600,
    ], $payload_over);

    $header  = array_filter($header, static fn($v) => $v !== null);
    $payload = array_filter($payload, static fn($v) => $v !== null);

    return b64url((string) json_encode($header)) . '.'
        . b64url((string) json_encode($payload)) . '.'
        . b64url('fake-signature');
}

/**
 * Provider stub returning queued results and counting fetches.
 */
class StubProvider implements GrndProviderInterface
{
    public int $fetches = 0;

    /** @var array<int, mixed> */
    private array $queue;

    public function __construct(array $queue)
    {
        $this->queue = $queue;
    }

    public function fetch()
    {
        $this->fetches++;
        $next = count($this->queue) > 1 ? array_shift($this->queue) : $this->queue[0];
        return $next;
    }
}

function wrap(string $grnd, int $expires_at = 0): array
{
    return ['grnd' => $grnd, 'expires_at' => $expires_at];
}

// -----------------------------------------------------------------------------
// 1. sanity_check matrix
// -----------------------------------------------------------------------------

echo "sanity_check\n";

check('valid GRND passes', TokenManager::sanity_check(make_grnd()) === true);

// `typ` is OPTIONAL per RFC 7519 §5.1 and the GRN spec; spec-conformant issuers
// (e.g. wpapi's GRND minter) omit it. Absence must NOT be a rejection reason.
check(
    'valid GRND without typ header passes (spec-conformant issuer)',
    TokenManager::sanity_check(make_grnd(['typ' => null])) === true
);

// When `typ` IS present, it must be "JWT" — otherwise a brand could sneak a
// non-JWT 3-part token past this check.
$r = TokenManager::sanity_check(make_grnd(['typ' => 'foo']));
check('non-JWT typ value rejected as malformed', is_wp_error($r) && $r->get_error_code() === 'wap_grnd_malformed');

$r = TokenManager::sanity_check('not-a-jwt');
check('non-JWT rejected as malformed', is_wp_error($r) && $r->get_error_code() === 'wap_grnd_malformed');

$r = TokenManager::sanity_check('!!!.' . b64url('{}') . '.sig');
check('undecodable header rejected as malformed', is_wp_error($r) && $r->get_error_code() === 'wap_grnd_malformed');

$r = TokenManager::sanity_check(make_grnd(['alg' => 'RS256']));
check('wrong alg (RS256) rejected', is_wp_error($r) && $r->get_error_code() === 'wap_grnd_bad_alg');

$r = TokenManager::sanity_check(make_grnd([], ['jti' => 'grn:2@int:grnd::other/nonce-1']));
check('wrong jti tag rejected', is_wp_error($r) && $r->get_error_code() === 'wap_grnd_bad_jti');

$r = TokenManager::sanity_check(make_grnd([], ['jti' => 'grn:1@int:grnd::wap/nonce-1']));
check('wrong GRN version rejected', is_wp_error($r) && $r->get_error_code() === 'wap_grnd_bad_jti');

$r = TokenManager::sanity_check(make_grnd([], ['jti' => null]));
check('missing jti rejected', is_wp_error($r) && $r->get_error_code() === 'wap_grnd_bad_jti');

$r = TokenManager::sanity_check(make_grnd([], ['exp' => null]));
check('missing exp rejected', is_wp_error($r) && $r->get_error_code() === 'wap_grnd_missing_exp');

$r = TokenManager::sanity_check(make_grnd([], ['exp' => 'soon']));
check('non-numeric exp rejected', is_wp_error($r) && $r->get_error_code() === 'wap_grnd_missing_exp');

check(
    'jti with system.environment segment passes',
    TokenManager::sanity_check(make_grnd([], ['jti' => 'grn:2@int:grnd:grnd.prod:wap/nonce-2'])) === true
);

$ai_config = make_grnd([], ['jti' => 'grn:2@int:grnd::ai-config/nonce-3']);
$r         = TokenManager::sanity_check($ai_config);
check('an ai-config jti is refused when no tag is given', is_wp_error($r) && $r->get_error_code() === 'wap_grnd_bad_jti' && strpos($r->get_error_message(), 'tag "wap"') !== false);
check('an ai-config jti passes when that tag is expected', TokenManager::sanity_check($ai_config, 'ai-config') === true);
$r = TokenManager::sanity_check(make_grnd(), 'ai-config');
check('a wap jti is refused when ai-config is expected, naming it', is_wp_error($r) && $r->get_error_code() === 'wap_grnd_bad_jti' && strpos($r->get_error_message(), 'tag "ai-config"') !== false);
check(
    'the expected tag is matched whole, not as a prefix',
    is_wp_error(TokenManager::sanity_check(make_grnd([], ['jti' => 'grn:2@int:grnd::ai-config-2/nonce-4']), 'ai-config'))
);
check(
    'the expected tag is quoted, not read as a pattern',
    is_wp_error(TokenManager::sanity_check(make_grnd([], ['jti' => 'grn:2@int:grnd::abc/nonce-5']), 'a.c'))
);

// -----------------------------------------------------------------------------
// 2. Cache lifecycle
// -----------------------------------------------------------------------------

echo "cache lifecycle\n";

$tm = new TokenManager();

// Fresh fetch is cached; the second get() serves from cache. Seed a fresh
// backing App Password so this tests GRND caching, not app-password rotation.
update_user_meta(7, 'wap_app_password_uuid_wp-rocket', 'uuid-7-fresh');
wap_test_seed_password(7, 'uuid-7-fresh', time());

$valid    = make_grnd();
$provider = new StubProvider([wrap($valid)]);
check('first get() returns the token', $tm->get(7, 'wp-rocket', $provider) === $valid);
check('second get() served from cache', $tm->get(7, 'wp-rocket', $provider) === $valid && $provider->fetches === 1);

// Force refresh bypasses a warm cache.
$tm->get(7, 'wp-rocket', $provider, true);
check('force refresh re-fetches despite warm cache', $provider->fetches === 2);

// Expiring-soon token (inside the 60s slack) is not served from cache.
$tm->forget(8, 'wp-rocket');
$soon          = make_grnd([], ['exp' => time() + 30]);
$soon_provider = new StubProvider([wrap($soon)]);
$tm->get(8, 'wp-rocket', $soon_provider);
$tm->get(8, 'wp-rocket', $soon_provider);
check('token expiring within slack triggers re-fetch', $soon_provider->fetches === 2);

// Invalid token from the provider: error surfaces, nothing cached.
$tm->forget(9, 'wp-rocket');
$bad_provider = new StubProvider([wrap(make_grnd(['alg' => 'HS256']))]);
$r = $tm->get(9, 'wp-rocket', $bad_provider);
check('invalid provider token surfaces WP_Error', is_wp_error($r) && $r->get_error_code() === 'wap_grnd_bad_alg');
check('invalid token is not cached', get_transient('wap_grnd_9_wp-rocket') === false);

// Issuer expires_at bounds the JWT exp downward, never upward.
$tm->forget(10, 'wp-rocket');
$long = make_grnd([], ['exp' => time() + 7200]);
$tm->get(10, 'wp-rocket', new StubProvider([wrap($long, time() + 600)]));
$row = get_transient('wap_grnd_10_wp-rocket');
check('issuer expires_at shortens cache expiry', is_array($row) && $row['expires_at'] <= time() + 600);

$tm->forget(10, 'wp-rocket');
$tm->get(10, 'wp-rocket', new StubProvider([wrap($long, time() + 999999)]));
$row = get_transient('wap_grnd_10_wp-rocket');
check('issuer expires_at cannot extend past jwt exp', is_array($row) && $row['expires_at'] <= time() + 7200);

// -----------------------------------------------------------------------------
// 3. App Password rotation ↔ GRND cache coupling
// -----------------------------------------------------------------------------

echo "rotation coupling\n";

$tm->forget(11, 'wp-rocket');
$rot_provider = new StubProvider([wrap(make_grnd())]);
$tm->get(11, 'wp-rocket', $rot_provider);
check('precondition: GRND cached before rotation', get_transient('wap_grnd_11_wp-rocket') !== false);

$apm = new AppPasswordManager();
update_user_meta(11, 'wap_client_consent_wp-rocket', time()); // provision() now refuses without consent on record.
$password = $apm->provision(11, 'wp-rocket', 'WP Rocket');
check('provision returns a password', $password === 'fresh-app-password');
check('provision invalidates the cached GRND', get_transient('wap_grnd_11_wp-rocket') === false);

// provision() doesn't populate this file's WP_Application_Passwords shim — seed "created" directly.
$uuid_11 = get_user_meta(11, 'wap_app_password_uuid_wp-rocket', true);
wap_test_seed_password(11, (string) $uuid_11, time());

$tm->get(11, 'wp-rocket', $rot_provider);
check('precondition: GRND re-cached before revocation', get_transient('wap_grnd_11_wp-rocket') !== false);
$apm->delete_stored_password(11, 'wp-rocket');
check('delete_stored_password invalidates the cached GRND', get_transient('wap_grnd_11_wp-rocket') === false);

// -----------------------------------------------------------------------------
// 4. A cached GRND is not served when the App Password should rotate, even
//    though the GRND's own exp is nowhere near due (the sync fix, RKM-2014).
// -----------------------------------------------------------------------------

echo "app password should_rotate forces a cache miss\n";

$tm->forget(12, 'wp-rocket');
update_user_meta(12, 'wap_app_password_uuid_wp-rocket', 'uuid-12-aging');
wap_test_seed_password(12, 'uuid-12-aging', time() - (51 * 60)); // past the 50-minute soft cutoff.

// GRND-expiry grounds alone would make this a clean cache hit.
$long_lived_grnd = make_grnd([], ['exp' => time() + 3600]);
$sync_provider   = new StubProvider([wrap($long_lived_grnd)]);

$tm->get(12, 'wp-rocket', $sync_provider);
check('precondition: GRND cached with an hour left on its own exp', get_transient('wap_grnd_12_wp-rocket') !== false);

$tm->get(12, 'wp-rocket', $sync_provider);
check(
    'a cache hit is refused when the App Password should rotate, despite a fresh GRND exp',
    $sync_provider->fetches === 2
);

// Conversely: once fresh again, the same cached GRND IS served — should_rotate-specific, not a forced refetch.
$tm->forget(13, 'wp-rocket');
update_user_meta(13, 'wap_app_password_uuid_wp-rocket', 'uuid-13-fresh');
wap_test_seed_password(13, 'uuid-13-fresh', time());
$fresh_pw_provider = new StubProvider([wrap(make_grnd())]);
$tm->get(13, 'wp-rocket', $fresh_pw_provider);
$tm->get(13, 'wp-rocket', $fresh_pw_provider);
check('a fresh App Password still allows a normal cache hit', $fresh_pw_provider->fetches === 1);

// -----------------------------------------------------------------------------
// Backoff: what TokenManager records, replays and clears
// -----------------------------------------------------------------------------

echo "backoff\n";

use GroupOne\WapClient\GrndBackoff;

$bo_name = GrndBackoff::issuer_name(20, 'wp-rocket');

$tagged = new StubProvider([new WP_Error('wap_grnd_exchange_failed', 'down', ['status' => 503, 'wap_failure' => 'outage'])]);
$tm->get(20, 'wp-rocket', $tagged);
check('a tagged provider failure is recorded with its kind', 'outage' === (get_transient($bo_name)['kind'] ?? null));
$replay = $tm->get(20, 'wp-rocket', $tagged);
check('the next call replays it without calling the provider', 1 === $tagged->fetches && is_wp_error($replay) && 'wap_grnd_backoff' === $replay->get_error_code());
$replay = $tm->get(20, 'wp-rocket', $tagged, true);
check('a forced refresh is replayed too', 1 === $tagged->fetches && is_wp_error($replay) && 'wap_grnd_backoff' === $replay->get_error_code());
check('the replay is not recorded over the original', 'wap_grnd_exchange_failed' === (get_transient($bo_name)['code'] ?? null));

$state          = get_transient($bo_name);
$state['until'] = time() - 1;
set_transient($bo_name, $state, 3000);
$ok = new StubProvider([wrap(make_grnd())]);
check('after the deadline the provider is called again', is_string($tm->get(20, 'wp-rocket', $ok)) && 1 === $ok->fetches);
check('and a success clears the backoff', false === get_transient($bo_name));

$untagged = new StubProvider([new WP_Error('host_down', 'a host error')]);
$tm->get(21, 'wp-rocket', $untagged);
check('an untagged failure (consent, host callable, replay) is not recorded', false === get_transient(GrndBackoff::issuer_name(21, 'wp-rocket')));

$malformed = new StubProvider([wrap('not-a-jwt')]);
$tm->get(22, 'wp-rocket', $malformed);
$state = get_transient(GrndBackoff::issuer_name(22, 'wp-rocket'));
check('a failed sanity check is recorded as flat', is_array($state) && 'flat' === $state['kind'] && 'wap_grnd_malformed' === $state['code']);

$tm->get(23, 'wp-rocket', new StubProvider([wrap(make_grnd())]));
set_transient(GrndBackoff::issuer_name(23, 'wp-rocket'), ['until' => time() + 60, 'code' => 'x', 'message' => 'x', 'kind' => 'flat', 'failures' => 0], 100);
$tm->forget(23, 'wp-rocket');
check('forget() leaves the backoff alone', false !== get_transient(GrndBackoff::issuer_name(23, 'wp-rocket')));

// -----------------------------------------------------------------------------
// Tagged and credential-less tokens
// -----------------------------------------------------------------------------

echo "jti tag and credential-less cache\n";

$tm->forget(30, 'wp-rocket');
$tagged_token = make_grnd([], ['jti' => 'grn:2@int:grnd::ai-config/nonce-6']);
$tagged       = new StubProvider([wrap($tagged_token)]);
check('get() accepts and returns a token with the named tag', $tm->get(30, 'wp-rocket', $tagged, false, 'ai-config') === $tagged_token);
check('and caches it', get_transient('wap_grnd_30_wp-rocket') !== false);

$wrong = $tm->get(31, 'wp-rocket', new StubProvider([wrap(make_grnd())]), false, 'ai-config');
check('get() refuses a wap token when another tag is named', is_wp_error($wrong) && $wrong->get_error_code() === 'wap_grnd_bad_jti');
check('and does not cache it', get_transient('wap_grnd_31_wp-rocket') === false);

// A user whose App Password is due for rotation: a credentialed cache hit is refused, a credential-less one is not.
$tm->forget(32, 'wp-rocket');
update_user_meta(32, 'wap_app_password_uuid_wp-rocket', 'uuid-32-aging');
wap_test_seed_password(32, 'uuid-32-aging', time() - (51 * 60));
$credentialed_token = make_grnd();
$bare_token         = make_grnd();
$tm->get(32, 'wp-rocket', new StubProvider([wrap($credentialed_token)]));
$bare = new StubProvider([wrap($bare_token)]);
check('get() with credentials false returns the token', $tm->get(32, 'wp-rocket', $bare, false, 'wap', false) === $bare_token);
check('it is cached under its own key', get_transient('wap_grnd_nc_32_wp-rocket') !== false);
check('the credentialed token is untouched', (get_transient('wap_grnd_32_wp-rocket')['grnd'] ?? null) === $credentialed_token);
check('a credential-less cache hit ignores an App Password due for rotation', $tm->get(32, 'wp-rocket', $bare, false, 'wap', false) === $bare_token && $bare->fetches === 1);
check('cached() reads each kind apart', $tm->cached(32, 'wp-rocket', false) === $bare_token && $tm->cached(32, 'wp-rocket') === null);

$tm->forget(32, 'wp-rocket', false);
check('forget(false) drops only the credential-less token', get_transient('wap_grnd_nc_32_wp-rocket') === false && get_transient('wap_grnd_32_wp-rocket') !== false);
$tm->get(32, 'wp-rocket', new StubProvider([wrap($bare_token)]), false, 'wap', false);
$tm->forget(32, 'wp-rocket');
check('forget() drops both', get_transient('wap_grnd_nc_32_wp-rocket') === false && get_transient('wap_grnd_32_wp-rocket') === false);

$nc_name = TokenManager::transient_pattern('wp-rocket');
check('the product pattern matches the credential-less name too', preg_match($nc_name, 'wap_grnd_nc_32_wp-rocket') === 1 && preg_match($nc_name, 'wap_grnd_nc_32_wp-rocket-pro') === 0);

// -----------------------------------------------------------------------------

echo $failures === 0 ? "\nAll tests passed.\n" : "\n{$failures} test(s) FAILED.\n";
exit($failures === 0 ? 0 : 1);
