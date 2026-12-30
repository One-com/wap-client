<?php
/**
 * Standalone tests for WapClient::uninstall() (Uninstaller).
 *
 * No PHPUnit dependency — run directly:
 *     php tests/test-uninstall.php
 *
 * Data is created through the library's own paths (consent, permission and column AJAX handlers,
 * UserRef::ensure(), AppPasswordManager::provision(), TokenManager::get()), then removed with
 * uninstall() while no surface is registered. Covers: one product removed and every other one
 * byte-identical (including a product whose slug is a prefix of the removed one), the
 * underscore-slug guard of permission keys in both directions, columns, the multisite sweep, the
 * pinned key formats, the transient coverage guard, the class map, and a cold PHP process that
 * loads the library through its autoloader only, plain and under a namespace prefix.
 * The real multisite check stays manual (see README, "Deactivation and uninstall").
 *
 * @package GroupOne\WapClient\Tests
 */

declare(strict_types=1);

error_reporting(E_ALL);

define('ABSPATH', '/');
define('WAP_CLIENT_DEV_MODE', true);
require __DIR__ . '/fixtures/uninstall-wordpress.php';

// -----------------------------------------------------------------------------
// Request-handling shims for the AJAX handlers the data is created through
// -----------------------------------------------------------------------------

$GLOBALS['wap_hooks'] = [];

/** Thrown by the wp_send_json_* shims, which normally end the request. */
class WapJsonSent extends \Exception
{
    public bool $success;

    public function __construct(bool $success)
    {
        parent::__construct('json');
        $this->success = $success;
    }
}

function add_action(string $hook, $callback, int $priority = 10, int $accepted_args = 1): bool
{
    $GLOBALS['wap_hooks'][$hook][] = $callback;
    return true;
}

function add_filter(string $hook, $callback, int $priority = 10, int $accepted_args = 1): bool
{
    return add_action($hook, $callback, $priority, $accepted_args);
}

function current_user_can(string $capability): bool
{
    return true;
}

function esc_html__(string $text, string $domain = 'default'): string
{
    return $text;
}

function _doing_it_wrong(string $function, string $message, string $version): void
{
    throw new \LogicException($function . ': ' . $message);
}

function sanitize_html_class(string $class): string
{
    return preg_replace('/[^A-Za-z0-9_-]/', '', $class);
}

function esc_url_raw(string $url): string
{
    return $url;
}

function esc_attr(string $text): string
{
    return htmlspecialchars($text, ENT_QUOTES, 'UTF-8');
}

function esc_html(string $text): string
{
    return htmlspecialchars($text, ENT_QUOTES, 'UTF-8');
}

function get_option(string $option, $default = false)
{
    return $default;
}

function is_ssl(): bool
{
    return true;
}

function wp_unslash($value)
{
    return $value;
}

function wp_create_nonce(string $action = ''): string
{
    return 'nonce-' . $action;
}

function check_ajax_referer(string $action = '', $query_arg = false, bool $stop = true)
{
    return 1;
}

function wp_send_json_success(array $data = [], int $status = 200): void
{
    throw new WapJsonSent(true);
}

function wp_send_json_error(array $data = [], int $status = 400): void
{
    throw new WapJsonSent(false);
}

function wp_get_current_user()
{
    return new class {
        public int $ID;

        public function __construct()
        {
            $this->ID = get_current_user_id();
        }

        public function exists(): bool
        {
            return $this->ID > 0;
        }
    };
}

require_once __DIR__ . '/../includes/class-config.php';
\GroupOne\WapClient\Config::configure(['version' => '1.0.0', 'url' => 'https://customer-site.test/wap-client/']);
require_once __DIR__ . '/../includes/class-screen-target.php';
require_once __DIR__ . '/../includes/class-consent-gate.php';
require_once __DIR__ . '/../includes/class-user-ref.php';
require_once __DIR__ . '/../includes/class-grnd-backoff.php';
require_once __DIR__ . '/../includes/class-token-manager.php';
require_once __DIR__ . '/../includes/class-grnd-provider.php';
require_once __DIR__ . '/../includes/class-grnd-service.php';
require_once __DIR__ . '/../includes/class-app-password-guard.php';
require_once __DIR__ . '/../includes/class-app-password-lock.php';
require_once __DIR__ . '/../includes/class-app-password-manager.php';
require_once __DIR__ . '/../includes/class-chat-widget.php';
require_once __DIR__ . '/../includes/class-chat-column.php';
require_once __DIR__ . '/../includes/class-uninstaller.php';
require_once __DIR__ . '/../includes/class-wap-client.php';

use GroupOne\WapClient\AppPasswordGuard;
use GroupOne\WapClient\AppPasswordManager;
use GroupOne\WapClient\ChatColumn;
use GroupOne\WapClient\ChatWidget;
use GroupOne\WapClient\ConsentGate;
use GroupOne\WapClient\GrndProviderInterface;
use GroupOne\WapClient\GrndService;
use GroupOne\WapClient\TokenManager;
use GroupOne\WapClient\Uninstaller;
use GroupOne\WapClient\UserRef;
use GroupOne\WapClient\WapClient;

// -----------------------------------------------------------------------------
// Harness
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

/** setAccessible() is a no-op since PHP 8.1 but still required on the 7.4 floor. */
function unlock($ref)
{
    if (PHP_VERSION_ID < 80100) {
        $ref->setAccessible(true);
    }
    return $ref;
}

/** Empty the surface registries: uninstall.php runs with nothing registered. */
function forget_registry(): void
{
    unlock(new ReflectionProperty(ChatWidget::class, 'pages'))->setValue(null, []);
    unlock(new ReflectionProperty(ChatColumn::class, 'columns'))->setValue(null, []);
}

function reset_state(): void
{
    wap_test_reset_wordpress();
    forget_registry();
    $GLOBALS['wap_hooks']                 = [];
    $GLOBALS['wap_test_current_user']     = 0;
    $GLOBALS['wap_test_plugin_dir']       = dirname(__DIR__, 2);
    $GLOBALS['wap_test_filters']['wap_client_enforced_network_wide'] = static function (): bool {
        return true;
    };
}

/** A provider returning a structurally valid GRND. */
class WapTestProvider implements GrndProviderInterface
{
    public function fetch()
    {
        $segment = static function (array $data): string {
            return rtrim(strtr(base64_encode((string) json_encode($data)), '+/', '-_'), '=');
        };
        $exp = time() + 3600;

        return [
            'grnd'       => $segment(['alg' => 'EdDSA', 'typ' => 'JWT']) . '.'
                . $segment(['jti' => 'grn:2@int:grnd:test:wap/abc', 'exp' => $exp]) . '.sig',
            'expires_at' => $exp,
        ];
    }
}

/** Register a column (its surface carries the product and one permission row, id "a"). */
function register_column(string $product, string $id = ''): string
{
    $id = '' === $id ? $product . '-assistant' : $id;
    ChatColumn::register([
        'id'          => $id,
        'product'     => $product,
        'server_url'  => 'https://wap.test',
        'grnd'        => ['issuer_url' => 'https://api.brand.test/grnd', 'license_key' => 'LICENSE'],
        'screens'     => ['toplevel_page_x'],
        'permissions' => [[
            'id'           => 'a',
            'label'        => 'Do a',
            'options'      => [['value' => 'allow', 'label' => 'Allow'], ['value' => 'deny', 'label' => 'Deny']],
            'defaultValue' => 'deny',
        ]],
    ]);

    return $id;
}

/** Run an AJAX handler as a user, returning whether it answered with a success. */
function ajax(int $user_id, callable $handler, array $post): bool
{
    $GLOBALS['wap_test_current_user'] = $user_id;
    $_POST                            = $post;
    try {
        $handler();
    } catch (WapJsonSent $sent) {
        return $sent->success;
    } finally {
        $_POST = [];
    }

    throw new \RuntimeException('the handler did not answer');
}

/** Everything the library stores for one user and product, created through its own code paths. */
function seed(int $user_id, string $product, string $column_id = ''): void
{
    $column_id = '' === $column_id ? $product . '-assistant' : $column_id;

    check("seed: consent of {$product}/{$user_id}", ajax($user_id, [ChatWidget::class, 'ajax_consent'], ['op' => 'grant', 'product' => $product]));
    check("seed: permission of {$product}/{$user_id}", ajax($user_id, [ChatWidget::class, 'ajax_permission_state'], ['op' => 'set', 'product' => $product, 'id' => 'a', 'value' => 'allow']));
    check("seed: column state of {$product}/{$user_id}", ajax($user_id, [ChatColumn::class, 'ajax_state'], ['op' => 'set', 'id' => $column_id, 'state' => 'expanded']));

    UserRef::ensure($user_id, $product);
    (new AppPasswordManager())->provision($user_id, $product, 'pw-' . $product);
    (new TokenManager())->get($user_id, $product, new WapTestProvider());
    (new TokenManager())->get($user_id, $product, new WapTestProvider(), false, 'wap', false);

    $throttle = unlock(new ReflectionMethod(GrndService::class, 'throttle_reauth'));
    $throttle->invoke(null, $user_id, $product);
}

/**
 * Whether a user meta key is one of a product's, by exact key.
 *
 * @param string[] $columns Column ids of the product.
 */
function owns_meta_key(string $key, string $product, array $columns): bool
{
    if (in_array($key, [ConsentGate::meta_key($product), UserRef::meta_key($product), ChatWidget::permission_meta_prefix($product) . 'a'], true)) {
        return true;
    }
    foreach ($columns as $column) {
        if (ChatColumn::meta_key($column) === $key) {
            return true;
        }
    }

    return AppPasswordGuard::product_for_key($key, true) === $product;
}

/** Whether an options-table name is a transient of the product. */
function owns_option(string $name, string $product): bool
{
    $name = 0 === strpos($name, '_transient_timeout_') ? substr($name, 19) : (0 === strpos($name, '_transient_') ? substr($name, 11) : '');
    foreach (Uninstaller::transient_patterns($product) as $pattern) {
        if (1 === preg_match($pattern, $name)) {
            return true;
        }
    }

    return false;
}

/**
 * What of a product is left: user meta keys, options rows, passwords.
 *
 * @param string[] $columns Column ids of the product.
 *
 * @return string[]
 */
function footprint(string $product, array $columns): array
{
    $found = [];
    foreach ($GLOBALS['wap_test_user_meta'] as $user_id => $meta) {
        foreach (array_keys($meta) as $key) {
            if (owns_meta_key((string) $key, $product, $columns)) {
                $found[] = "meta {$user_id} {$key}";
            }
        }
    }
    foreach ($GLOBALS['wap_test_blog_options'] as $blog => $options) {
        foreach (array_keys($options) as $name) {
            if (owns_option((string) $name, $product)) {
                $found[] = "option {$blog} {$name}";
            }
        }
    }
    foreach ($GLOBALS['wap_test_pws'] as $user_id => $items) {
        foreach ($items as $item) {
            if ('pw-' . $product === $item['name']) {
                $found[] = "password {$user_id} {$item['uuid']}";
            }
        }
    }
    sort($found);

    return $found;
}

/**
 * Everything that is not the product's, serialised.
 *
 * @param string[] $columns Column ids of the product.
 */
function the_rest(string $product, array $columns): string
{
    $meta = [];
    foreach ($GLOBALS['wap_test_user_meta'] as $user_id => $rows) {
        foreach ($rows as $key => $value) {
            if (!owns_meta_key((string) $key, $product, $columns)) {
                $meta[$user_id][$key] = $value;
            }
        }
    }
    $options = [];
    foreach ($GLOBALS['wap_test_blog_options'] as $blog => $rows) {
        foreach ($rows as $name => $value) {
            if (!owns_option((string) $name, $product)) {
                $options[$blog][$name] = $value;
            }
        }
    }
    $passwords = [];
    foreach ($GLOBALS['wap_test_pws'] as $user_id => $items) {
        foreach ($items as $item) {
            if ('pw-' . $product !== $item['name']) {
                $passwords[$user_id][] = $item;
            }
        }
    }

    return serialize([$meta, $options, $passwords, $GLOBALS['wap_test_site_options']]);
}

// -----------------------------------------------------------------------------
// One product removed, every other kept
// -----------------------------------------------------------------------------

echo "Single site\n";

reset_state();
foreach (['wprocket', 'wprocket-pro', 'rank', 'rank_math'] as $slug) {
    register_column($slug);
}
register_column('wprocket', 'wprocket-extra');
foreach ([5, 6] as $uid) {
    foreach (['wprocket', 'wprocket-pro', 'rank', 'rank_math'] as $slug) {
        seed($uid, $slug);
    }
}
ajax(5, [ChatColumn::class, 'ajax_state'], ['op' => 'set', 'id' => 'wprocket-extra', 'state' => 'collapsed']);
// A shared item and the capability grant must survive too.
$wrap_key = '_transient_wap_wrap_key_' . md5('https://wap.test');
$GLOBALS['wap_test_blog_options'][1][$wrap_key]          = 'wrap-key';
$GLOBALS['wap_test_user_meta'][5]['wap_capabilities']    = ['wap_use_ai' => true];
$GLOBALS['wap_test_site_options']['wap_client_sweep']    = 'done';

$columns_wprocket = ['wprocket-assistant', 'wprocket-extra'];
$before           = footprint('wprocket', $columns_wprocket);
check('U1 the product has data on every layer before the uninstall', count($before) >= 2 * 7 + 1);

$rest_before = the_rest('wprocket', $columns_wprocket);
forget_registry();
WapClient::uninstall('wprocket', ['wprocket-assistant']);

check('U1 consent, reference, permission, column, password and tokens of the product are gone for both users', [] === footprint('wprocket', ['wprocket-assistant']));
check('U1 the column id the caller did not pass survives', 'collapsed' === ($GLOBALS['wap_test_user_meta'][5][ChatColumn::meta_key('wprocket-extra')] ?? ''));
check('U1 every other product, the shared items and the capability are byte-identical', $rest_before === the_rest('wprocket', $columns_wprocket));
check('U1 the wrap-key transient and the sweep option are kept', 'wrap-key' === ($GLOBALS['wap_test_blog_options'][1][$wrap_key] ?? '') && 'done' === ($GLOBALS['wap_test_site_options']['wap_client_sweep'] ?? ''));
check('U1 the prefix-sharing product keeps its password', 2 === count(array_filter(array_merge(...array_values($GLOBALS['wap_test_pws'])), static function (array $i): bool {
    return 'pw-wprocket-pro' === $i['name'];
})));
check('U1 the lock rows are released', [] === $GLOBALS['wpdb']->options);

WapClient::uninstall('wprocket', ['wprocket-assistant']);
check('U2 calling twice is harmless', $rest_before === the_rest('wprocket', $columns_wprocket));

$state = serialize([$GLOBALS['wap_test_user_meta'], $GLOBALS['wap_test_blog_options']]);
WapClient::uninstall('', ['wprocket-assistant']);
WapClient::uninstall('  !! ', []);
WapClient::uninstall('wprocket', ['', '!!']);
check('U3 an empty or unsanitisable slug and column id remove nothing', $state === serialize([$GLOBALS['wap_test_user_meta'], $GLOBALS['wap_test_blog_options']]));

check('U4 consent is gone, so the consent screen shows again', false === ConsentGate::is_granted(5, 'wprocket') && true === ConsentGate::is_granted(5, 'wprocket-pro'));

// -----------------------------------------------------------------------------
// Underscore slugs: the permission-key guard, both directions
// -----------------------------------------------------------------------------

echo "Underscore slugs\n";

reset_state();
foreach (['rank', 'rank_math'] as $slug) {
    register_column($slug);
    seed(5, $slug);
}
forget_registry();
$rank_key      = ChatWidget::permission_meta_prefix('rank') . 'a';
$rank_math_key = ChatWidget::permission_meta_prefix('rank_math') . 'a';
check('U5 both permission keys exist and the shorter prefix matches both', isset($GLOBALS['wap_test_user_meta'][5][$rank_key], $GLOBALS['wap_test_user_meta'][5][$rank_math_key]) && 0 === strpos($rank_math_key, ChatWidget::permission_meta_prefix('rank')));

WapClient::uninstall('rank', ['rank-assistant']);
check('U5 uninstall rank removes its permission key', !isset($GLOBALS['wap_test_user_meta'][5][$rank_key]));
check('U5 uninstall rank keeps the longer product rank_math\'s', isset($GLOBALS['wap_test_user_meta'][5][$rank_math_key]) && [] !== footprint('rank_math', ['rank_math-assistant']));

reset_state();
foreach (['rank', 'rank_math'] as $slug) {
    register_column($slug);
    seed(5, $slug);
}
forget_registry();
WapClient::uninstall('rank_math', ['rank_math-assistant']);
check('U6 uninstall rank_math removes its permission key', !isset($GLOBALS['wap_test_user_meta'][5][$rank_math_key]) && [] === footprint('rank_math', ['rank_math-assistant']));
check('U6 uninstall rank_math keeps rank\'s', isset($GLOBALS['wap_test_user_meta'][5][$rank_key]) && [] !== footprint('rank', ['rank-assistant']));

// A key built the same way by both products cannot be told apart: the longest known slug keeps it.
reset_state();
foreach (['rank', 'rank_math'] as $slug) {
    register_column($slug);
    seed(5, $slug);
}
forget_registry();
$ambiguous = ChatWidget::permission_meta_prefix('rank') . 'math_b';
$GLOBALS['wap_test_user_meta'][5][$ambiguous] = 'allow';
WapClient::uninstall('rank', []);
check('U6 limit: an ambiguous key is kept when the shorter product goes (an orphan)', isset($GLOBALS['wap_test_user_meta'][5][$ambiguous]));

// An unescaped "_" in the LIKE would also select the keys of "rankx", a product nothing else reveals.
reset_state();
$lookalike = ChatWidget::permission_meta_prefix('rankx') . 'a';
$GLOBALS['wap_test_user_meta'][5][$lookalike]                                   = 'allow';
$GLOBALS['wap_test_user_meta'][5][ChatWidget::permission_meta_prefix('rank') . 'a'] = 'allow';
WapClient::uninstall('rank', []);
check('U6 a look-alike product\'s permission key survives (LIKE is escaped)', isset($GLOBALS['wap_test_user_meta'][5][$lookalike]) && !isset($GLOBALS['wap_test_user_meta'][5][ChatWidget::permission_meta_prefix('rank') . 'a']));

// A product known only from its uuid key still guards its permission keys.
reset_state();
register_column('rank');
seed(5, 'rank');
forget_registry();
$GLOBALS['wap_test_user_meta'][5][AppPasswordGuard::build_meta_key('rank_math')] = 'uuid-x';
$GLOBALS['wap_test_user_meta'][5][$rank_math_key]                                = 'allow';
WapClient::uninstall('rank', []);
check('U6 a longer product known by its password key only keeps its permission keys', isset($GLOBALS['wap_test_user_meta'][5][$rank_math_key]));

// -----------------------------------------------------------------------------
// Multisite
// -----------------------------------------------------------------------------

echo "Multisite\n";

/** Seed one product on a site of the network: password, tokens and re-auth counter, as the code paths write them there. */
function seed_on_site(int $blog_id, int $user_id, string $product): void
{
    switch_to_blog($blog_id);
    (new AppPasswordManager())->provision($user_id, $product, 'pw-' . $product);
    (new TokenManager())->get($user_id, $product, new WapTestProvider());
    unlock(new ReflectionMethod(GrndService::class, 'throttle_reauth'))->invoke(null, $user_id, $product);
    restore_current_blog();
}

reset_state();
$GLOBALS['wap_test_multisite'] = true;
$GLOBALS['wap_test_sites']     = [1, 2, 3];
foreach (['wprocket', 'wprocket-pro'] as $slug) {
    register_column($slug);
    $GLOBALS['wap_test_current_user'] = 5;
    ajax(5, [ChatWidget::class, 'ajax_consent'], ['op' => 'grant', 'product' => $slug]);
    UserRef::ensure(5, $slug);
    foreach ([1, 2, 3] as $blog) {
        seed_on_site($blog, 5, $slug);
    }
}
forget_registry();
$GLOBALS['wap_test_site_log'] = [];
$rest_before                  = the_rest('wprocket', []);
check('U7 the product has a password key and tokens on each site', 3 === count(array_filter(array_keys($GLOBALS['wap_test_user_meta'][5]), static function (string $k): bool {
    return 'wprocket' === AppPasswordGuard::product_for_key($k, true);
})) && 3 === count($GLOBALS['wap_test_blog_options']));

$sweep_events = static function (string $product): int {
    $key = AppPasswordManager::EXPIRED_SWEEP_EVENT . '|' . json_encode([$product]);
    return count(array_filter($GLOBALS['wap_test_blog_cron'], static fn(array $events): bool => isset($events[$key])));
};
check('U7 each site scheduled the hourly expired-password sweep of each product', 3 === $sweep_events('wprocket') && 3 === $sweep_events('wprocket-pro'));

WapClient::uninstall('wprocket');
check('U7 its password keys, passwords and transients are gone on every site', [] === footprint('wprocket', []));
check("U7 its sweep is unscheduled on every site, the other product's is not", 0 === $sweep_events('wprocket') && 3 === $sweep_events('wprocket-pro'));
check('U7 the other product is untouched on every site', $rest_before === the_rest('wprocket', []));
check('U7 each site was visited once and left again', [['switch', 1], ['restore'], ['switch', 2], ['restore'], ['switch', 3], ['restore']] === array_values(array_filter($GLOBALS['wap_test_site_log'], static function (array $e): bool {
    return 'get_sites' !== $e[0];
})));
check('U7 the current site is back', 1 === $GLOBALS['wap_test_blog_id'] && 'wp_' === $GLOBALS['wpdb']->prefix);

// More sites than one page: paged.
reset_state();
$GLOBALS['wap_test_multisite'] = true;
$GLOBALS['wap_test_sites']     = range(1, 205);
UserRef::ensure(5, 'wprocket');
WapClient::uninstall('wprocket');
$pages = array_values(array_filter($GLOBALS['wap_test_site_log'], static function (array $e): bool {
    return 'get_sites' === $e[0];
}));
check('U7 205 sites are fetched in pages of 100', [['get_sites', 0, 100], ['get_sites', 100, 100], ['get_sites', 200, 100]] === $pages);

// A failure on one site still restores the site, and surfaces.
reset_state();
$GLOBALS['wap_test_multisite']              = true;
$GLOBALS['wap_test_sites']                  = [1, 2];
$GLOBALS['wap_test_fail_options_of_blog']   = 2;
$caught = null;
try {
    WapClient::uninstall('wprocket');
} catch (\RuntimeException $e) {
    $caught = $e;
}
check('U7 a failing site surfaces its error', null !== $caught);
check('U7 and restore_current_blog() ran after it', 1 === $GLOBALS['wap_test_blog_id'] && [] === $GLOBALS['wap_test_blog_stack']);

// -----------------------------------------------------------------------------
// The stand-in database is as strict as MySQL's LIKE
// -----------------------------------------------------------------------------

echo "Strict LIKE\n";

reset_state();
$db = $GLOBALS['wpdb'];
check('LIKE: "_" is a wildcard when unescaped', $db->strict_like('_transient_wap_grnd_%', 'Xtransient_wap_grnd_1_p'));
check('LIKE: esc_like() makes it literal', !$db->strict_like($db->esc_like('_transient_wap_grnd_') . '%', 'Xtransient_wap_grnd_1_p') && $db->strict_like($db->esc_like('_transient_wap_grnd_') . '%', '_transient_wap_grnd_1_p'));
check('LIKE: "%" is a wildcard when unescaped', $db->strict_like('a%b', 'axxb') && !$db->strict_like($db->esc_like('a%b'), 'axxb'));
$GLOBALS['wap_test_blog_options'][1] = ['_transientXwap_grnd_1_wprocket' => 'x', '_transient_wap_grnd_1_wprocket' => 'y'];
$names = $db->get_col($db->prepare('SELECT option_name FROM wp_options WHERE option_name LIKE %s', '_transient_wap_grnd_%'));
check('LIKE: an unescaped pattern over-matches a look-alike row, which the library\'s escaped query does not', 2 === count($names));
$GLOBALS['wap_test_user_meta'][5]['wapXclient_consent_x'] = 1;
$GLOBALS['wap_test_user_meta'][5][ConsentGate::meta_key('wprocket')] = 1;
$selected = $db->get_results($db->prepare('SELECT DISTINCT user_id, meta_key FROM wp_usermeta WHERE meta_key LIKE %s', $db->esc_like(ConsentGate::meta_key('')) . '%'));
check('LIKE: the escaped consent prefix skips a look-alike key', 1 === count($selected));

// -----------------------------------------------------------------------------
// Key formats, pinned to their literals
// -----------------------------------------------------------------------------

echo "Key formats\n";

reset_state();
check('F1 consent key', 'wap_client_consent_wp-rocket' === ConsentGate::meta_key('WP-Rocket!'));
check('F1 user reference key', 'wap_client_user_ref_wp-rocket' === UserRef::meta_key('WP-Rocket!'));
check('F1 permission prefix', 'wap_client_permission_rank_math_' === ChatWidget::permission_meta_prefix('Rank_Math'));
check('F1 column key', 'wap_client_column_my-col' === ChatColumn::meta_key('my-col'));
check('F1 re-auth counter key', 'wap_grnd_rl_7_wp-rocket' === GrndService::throttle_key(7, 'WP-Rocket'));
(new TokenManager())->get(7, 'wp-rocket', new WapTestProvider());
check('F1 cached GRND transient', isset($GLOBALS['wap_test_blog_options'][1]['_transient_wap_grnd_7_wp-rocket']));
(new TokenManager())->get(7, 'wp-rocket', new WapTestProvider(), false, 'wap', false);
check('F1 cached credential-less GRND transient', isset($GLOBALS['wap_test_blog_options'][1]['_transient_wap_grnd_nc_7_wp-rocket']));
$token   = TokenManager::transient_pattern('wp-rocket');
$counter = GrndService::throttle_pattern('wp-rocket');
check('F2 the token pattern matches any user\'s key of the product only', 1 === preg_match($token, 'wap_grnd_7_wp-rocket') && 1 === preg_match($token, 'wap_grnd_123_wp-rocket')
    && 0 === preg_match($token, 'wap_grnd_7_wp-rocket-pro') && 0 === preg_match($token, 'wap_grnd_7_xwp-rocket') && 0 === preg_match($token, 'wap_grnd_rl_7_wp-rocket') && 0 === preg_match($token, "wap_grnd_7_wp-rocket\n"));
check('F2 the counter pattern matches any user\'s key of the product only', 1 === preg_match($counter, 'wap_grnd_rl_7_wp-rocket')
    && 0 === preg_match($counter, 'wap_grnd_rl_7_wp-rocket-pro') && 0 === preg_match($counter, 'wap_grnd_rl_x_wp-rocket') && 0 === preg_match($counter, 'wap_grnd_7_wp-rocket'));
check('F2 the credential-less token name is matched like the credentialed one', 1 === preg_match($token, 'wap_grnd_nc_7_wp-rocket') && 0 === preg_match($token, 'wap_grnd_nc_7_wp-rocket-pro') && 0 === preg_match($token, 'wap_grnd_nc_x_wp-rocket'));
check('F2 a hyphenated slug is matched literally', 1 === preg_match(TokenManager::transient_pattern('a-b'), 'wap_grnd_1_a-b') && 0 === preg_match(TokenManager::transient_pattern('a-b'), 'wap_grnd_1_axb'));

// -----------------------------------------------------------------------------
// Every per-product transient of the library is covered
// -----------------------------------------------------------------------------

echo "Transient coverage\n";

/**
 * The transient name prefixes a source sets that no Uninstaller pattern covers.
 *
 * A prefix is a "wap_…_" literal in a file calling set_transient(); a sample name built from it
 * must match a pattern, unless it is one of the items shared by every product.
 *
 * @return string[]
 */
function uncovered_transient_prefixes(string $source): array
{
    $shared = ['wap_wrap_key_', 'wap_wrap_key_backoff_'];
    if (false === strpos($source, 'set_transient(') || !preg_match_all("/'(wap_[a-z0-9_]*_)'/", $source, $found)) {
        return [];
    }

    $uncovered = [];
    foreach (array_unique($found[1]) as $prefix) {
        $covered = in_array($prefix, $shared, true);
        foreach (Uninstaller::transient_patterns('probe') as $pattern) {
            $covered = $covered || 1 === preg_match($pattern, $prefix . '7_probe');
        }
        if (!$covered) {
            $uncovered[] = $prefix;
        }
    }

    return $uncovered;
}

$uncovered = [];
foreach ((array) glob(dirname(__DIR__) . '/includes/class-*.php') as $file) {
    $uncovered = array_merge($uncovered, uncovered_transient_prefixes((string) file_get_contents($file)));
}
check('T1 every transient the library sets is swept or shared (' . implode(', ', $uncovered) . ')', [] === $uncovered);
check('T1 the guard flags a new per-product transient', ['wap_grnd_probe_'] === uncovered_transient_prefixes("set_transient('wap_grnd_probe_' . \$x, 1);"));
check('T1 the guard flags one outside the wap_grnd_ family too', ['wap_other_'] === uncovered_transient_prefixes("set_transient(\$k = 'wap_other_' . \$x, 1);"));
check('T1 every pattern sits under a prefix of the options-table query', (function (): bool {
    $prefixes = (new ReflectionClassConstant(Uninstaller::class, 'TRANSIENT_NAME_PREFIXES'))->getValue();
    foreach (['wap_grnd_7_probe', 'wap_grnd_rl_7_probe'] as $name) {
        $under = false;
        foreach ($prefixes as $prefix) {
            $under = $under || 0 === strpos($name, $prefix);
        }
        if (!$under) {
            return false;
        }
    }

    return true;
})());

// -----------------------------------------------------------------------------
// U8: the class map lists Uninstaller
// -----------------------------------------------------------------------------

echo "Class map\n";

$root   = dirname(__DIR__);
$source = (string) file_get_contents($root . '/wap-client.php');
$map    = [];
if (preg_match_all('/^\s*(?:\'([^\']+)\'|\\\\?([A-Za-z0-9_\\\\]+)::class)\s*=>\s*__DIR__\s*\.\s*\'([^\']+)\'/m', $source, $rows, PREG_SET_ORDER)) {
    foreach ($rows as $row) {
        $name = '' !== $row[1] ? str_replace('\\\\', '\\', $row[1]) : $row[2];
        if (false === strpos($name, '\\')) {
            $name = 'GroupOne\\WapClient\\' . $name;
        }
        $map[$name] = $root . $row[3];
    }
}
check('U8 Uninstaller is mapped to its file', realpath($map['GroupOne\\WapClient\\Uninstaller'] ?? '') === realpath($root . '/includes/class-uninstaller.php'));
check('U8 the use import exists, so a namespace prefixer rewrites the entry', false !== strpos($source, "use GroupOne\\WapClient\\Uninstaller;"));

// -----------------------------------------------------------------------------
// Cold process: the library loaded through its autoloader only, no Bootstrap::boot()
// -----------------------------------------------------------------------------

echo "Cold process\n";

/** Copy the library into a temp dir, optionally under a namespace prefix, with no eval of its strict_types files. */
function copy_library(string $namespace_prefix): string
{
    $dir = sys_get_temp_dir() . '/wap-uninstall-' . bin2hex(random_bytes(4));
    mkdir($dir . '/includes', 0777, true);
    $files = array_merge(
        [dirname(__DIR__) . '/wap-client.php', dirname(__DIR__) . '/wap-client-api.php'],
        (array) glob(dirname(__DIR__) . '/includes/*.php')
    );
    foreach ($files as $file) {
        $target = $dir . ('includes' === basename(dirname($file)) ? '/includes/' : '/') . basename($file);
        $code   = (string) file_get_contents($file);
        if ('' !== $namespace_prefix) {
            $code = str_replace('GroupOne\\WapClient', $namespace_prefix . '\\GroupOne\\WapClient', $code);
        }
        file_put_contents($target, $code);
    }

    return $dir;
}

function remove_dir(string $dir): void
{
    foreach ((array) glob($dir . '/includes/*.php') as $file) {
        unlink($file);
    }
    foreach ((array) glob($dir . '/*') as $file) {
        is_dir($file) ? @rmdir($file) : unlink($file);
    }
    @rmdir($dir);
}

/**
 * Run a script in a fresh PHP process: only the WordPress stand-ins and the copy's entry file are loaded.
 *
 * @return array<string, mixed>|null The decoded JSON the script printed, null when the process failed.
 */
function run_cold(string $dir, string $facade_namespace, array &$output): ?array
{
    $script = $dir . '/cold.php';
    $body   = <<<'PHP'
<?php
declare(strict_types=1);
error_reporting(E_ALL);
define('ABSPATH', '/');
define('WAP_CLIENT_DEV_MODE', true);
require $argv[1];
function plugin_dir_path($f) { return dirname($f) . '/'; }
function plugin_dir_url($f) { return 'https://site.test/'; }
function register_activation_hook(...$a) {}
function register_deactivation_hook(...$a) {}
function add_action($hook, $cb, $prio = 10) { $GLOBALS['hooks'][] = $hook; }
require $argv[2] . '/wap-client.php';
$ns = $argv[3];
$consent = $ns . '\ConsentGate';
$ref     = $ns . '\UserRef';
$guard   = $ns . '\AppPasswordGuard';
$service = $ns . '\GrndService';
$facade  = $ns . '\WapClient';
foreach (['wprocket', 'wprocket-pro'] as $product) {
    update_user_meta(5, $consent::meta_key($product), 1);
    update_user_meta(5, $ref::meta_key($product), str_repeat('a', 32));
    update_user_meta(5, $guard::build_meta_key($product), 'uuid-' . $product);
    $GLOBALS['wap_test_pws'][5][] = ['uuid' => 'uuid-' . $product, 'app_id' => constant($ns . '\AppPasswordManager::APP_ID'), 'name' => $product, 'created' => time()];
    set_transient($service::throttle_key(5, $product), ['count' => 1], 300);
    set_transient('wap_grnd_5_' . $product, ['grnd' => 'x'], 300);
    set_transient('wap_grnd_nc_5_' . $product, ['grnd' => 'x'], 300);
}
$facade::uninstall('wprocket', []);
echo json_encode([
    'meta'       => array_keys($GLOBALS['wap_test_user_meta'][5]),
    'options'    => array_keys($GLOBALS['wap_test_blog_options'][1] ?? []),
    'passwords'  => array_column($GLOBALS['wap_test_pws'][5] ?? [], 'name'),
    'class'      => class_exists($ns . '\Uninstaller', false),
    'booted'     => class_exists($ns . '\\Bootstrap', false),
]);
PHP;
    file_put_contents($script, $body);

    $command = escapeshellarg(PHP_BINARY) . ' -d display_errors=1 ' . escapeshellarg($script) . ' '
        . escapeshellarg(__DIR__ . '/fixtures/uninstall-wordpress.php') . ' ' . escapeshellarg($dir) . ' '
        . escapeshellarg($facade_namespace) . ' 2>&1';
    $output = [];
    exec($command, $output);
    $decoded = json_decode(implode("\n", $output), true);

    return is_array($decoded) ? $decoded : null;
}

foreach (['plain' => '', 'prefixed' => 'Acme\\Vendor'] as $variant => $prefix) {
    $dir    = copy_library($prefix);
    $output = [];
    $result = run_cold($dir, ('' === $prefix ? '' : $prefix . '\\') . 'GroupOne\\WapClient', $output);
    remove_dir($dir);

    check("C1 {$variant}: a fresh process uninstalls through the autoloader alone (" . substr(implode(' | ', $output), 0, 200) . ')', null !== $result);
    $options = (array) ($result['options'] ?? []);
    sort($options);
    check("C1 {$variant}: only the removed product's data went", ['wap_client_consent_wprocket-pro', 'wap_client_user_ref_wprocket-pro', 'wap_app_password_uuid_wprocket-pro'] === ($result['meta'] ?? null)
        && ['_transient_timeout_wap_grnd_5_wprocket-pro', '_transient_timeout_wap_grnd_nc_5_wprocket-pro', '_transient_timeout_wap_grnd_rl_5_wprocket-pro', '_transient_wap_grnd_5_wprocket-pro', '_transient_wap_grnd_nc_5_wprocket-pro', '_transient_wap_grnd_rl_5_wprocket-pro'] === $options
        && ['wprocket-pro'] === ($result['passwords'] ?? null));
    check("C1 {$variant}: Uninstaller was autoloaded and the library never booted", true === ($result['class'] ?? false) && false === ($result['booted'] ?? true));
}

echo $failures === 0 ? "\nAll tests passed.\n" : "\n{$failures} test(s) FAILED.\n";
exit($failures === 0 ? 0 : 1);
