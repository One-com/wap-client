<?php
/**
 * WordPress stand-ins for the uninstall tests: user meta, transients and options kept per site,
 * the multisite switching functions, core's Application Password store, and a $wpdb whose LIKE
 * is as strict as MySQL's, so a pattern missing its esc_like() fails a test instead of passing.
 *
 * State, all reset by wap_test_reset_wordpress():
 *   $GLOBALS['wap_test_user_meta']     [user_id => [meta_key => value]], network-wide
 *   $GLOBALS['wap_test_blog_options']  [blog_id => [option_name => value]], one options table per site
 *   $GLOBALS['wap_test_sites']         int[] site ids returned by get_sites()
 *   $GLOBALS['wap_test_site_log']      switch_to_blog() / restore_current_blog() calls, in order
 *   $GLOBALS['wap_test_pws']           [user_id => Application Password items]
 *   $GLOBALS['wap_test_fail_options_of_blog']  blog id whose options table query throws, default none
 *
 * Loaded by the in-process test and by the cold-process script, which needs nothing else.
 *
 * @package GroupOne\WapClient\Tests
 */

declare(strict_types=1);

require_once __DIR__ . '/app-password-shims.php';

if (!defined('HOUR_IN_SECONDS')) {
    define('HOUR_IN_SECONDS', 3600);
}
if (!defined('MINUTE_IN_SECONDS')) {
    define('MINUTE_IN_SECONDS', 60);
}

/**
 * $wpdb over the global stores above, for the queries the uninstall path runs.
 */
class WapTestUninstallWpdb extends WapTestAppPasswordWpdb
{
    /** @var string */
    public $prefix = 'wp_';

    /** @var string[] Every SELECT run, in order. */
    public $selects = [];

    public function __construct()
    {
        parent::__construct('wap_test_user_meta', 'wap_test_pws');
    }

    /**
     * Whether a SQL LIKE pattern matches the whole value: "%" and "_" are wildcards, a backslash escapes.
     */
    public function strict_like(string $pattern, string $value): bool
    {
        $regex = '';
        for ($i = 0, $n = strlen($pattern); $i < $n; $i++) {
            $c = $pattern[$i];
            if ('\\' === $c && $i + 1 < $n) {
                $regex .= preg_quote($pattern[++$i], '/');
            } elseif ('%' === $c) {
                $regex .= '.*';
            } elseif ('_' === $c) {
                $regex .= '.';
            } else {
                $regex .= preg_quote($c, '/');
            }
        }

        return 1 === preg_match('/^' . $regex . '$/s', $value);
    }

    /** @param string[] $patterns */
    private function any_like(array $patterns, string $value): bool
    {
        foreach ($patterns as $pattern) {
            if ($this->strict_like((string) $pattern, $value)) {
                return true;
            }
        }

        return false;
    }

    public function get_results(array $prepared, $output = null): array
    {
        $this->selects[] = $prepared['sql'];
        $args = $prepared['args'];
        $rows = [];

        if (0 === strpos($prepared['sql'], 'SELECT DISTINCT user_id, meta_key')) {
            foreach ($GLOBALS['wap_test_user_meta'] as $user_id => $meta) {
                foreach ($meta as $key => $value) {
                    if ($this->any_like($args, (string) $key)) {
                        $rows[] = ['user_id' => (string) $user_id, 'meta_key' => (string) $key];
                    }
                }
            }

            return $rows;
        }

        // SELECT meta_key, meta_value … WHERE user_id = %d AND meta_key LIKE %s
        foreach ($GLOBALS['wap_test_user_meta'][$args[0]] ?? [] as $key => $value) {
            if ($this->strict_like((string) $args[1], (string) $key)) {
                $rows[] = ['meta_key' => (string) $key, 'meta_value' => $value];
            }
        }

        return $rows;
    }

    public function get_col(array $prepared): array
    {
        $this->selects[] = $prepared['sql'];
        $sql  = $prepared['sql'];
        $args = $prepared['args'];

        if (0 === strpos($sql, 'SELECT DISTINCT user_id')) {
            [, $like_tag, $like_key] = $args;
            $users = [];
            foreach ($GLOBALS['wap_test_pws'] ?? [] as $user_id => $items) {
                if ($this->strict_like($like_tag, serialize(array_values($items)))) {
                    $users[$user_id] = (string) $user_id;
                }
            }
            foreach ($GLOBALS['wap_test_user_meta'] as $user_id => $meta) {
                foreach (array_keys($meta) as $key) {
                    if ($this->strict_like($like_key, (string) $key)) {
                        $users[$user_id] = (string) $user_id;
                    }
                }
            }

            return array_values($users);
        }

        if (0 === strpos($sql, 'SELECT DISTINCT meta_key')) {
            $keys = [];
            foreach ($GLOBALS['wap_test_user_meta'] as $meta) {
                foreach (array_keys($meta) as $key) {
                    if ($this->any_like($args, (string) $key)) {
                        $keys[(string) $key] = (string) $key;
                    }
                }
            }

            return array_values($keys);
        }

        if (0 === strpos($sql, 'SELECT option_name FROM ')) {
            $blog_id = 'wp_' === $this->prefix ? 1 : (int) preg_replace('/\D/', '', $this->prefix);
            if (($GLOBALS['wap_test_fail_options_of_blog'] ?? 0) === $blog_id) {
                throw new RuntimeException('options table of site ' . $blog_id . ' unavailable');
            }
            $names   = [];
            foreach (array_keys($GLOBALS['wap_test_blog_options'][$blog_id] ?? []) as $name) {
                if ($this->any_like($args, (string) $name)) {
                    $names[] = (string) $name;
                }
            }

            return $names;
        }

        // SELECT meta_key … WHERE user_id = %d AND meta_key LIKE %s
        $keys = [];
        foreach (array_keys($GLOBALS['wap_test_user_meta'][$args[0]] ?? []) as $key) {
            if ($this->strict_like((string) $args[1], (string) $key)) {
                $keys[] = (string) $key;
            }
        }

        return $keys;
    }
}

/** Reset every store and the multisite state; the lock rows live on the $wpdb object. */
function wap_test_reset_wordpress(): void
{
    $GLOBALS['wap_test_user_meta']       = [];
    $GLOBALS['wap_test_blog_options']    = [];
    $GLOBALS['wap_test_blog_cron']       = [];
    $GLOBALS['wap_test_sites']           = [1];
    $GLOBALS['wap_test_site_log']        = [];
    $GLOBALS['wap_test_blog_stack']      = [];
    $GLOBALS['wap_test_pws']             = [];
    $GLOBALS['wap_test_rest']            = [];
    $GLOBALS['wap_test_multisite']       = false;
    $GLOBALS['wap_test_blog_id']         = 1;
    $GLOBALS['wap_test_network_ids']     = [1];
    $GLOBALS['wap_test_sitewide_plugins'] = [];
    $GLOBALS['wap_test_site_options']    = [];
    $GLOBALS['wap_test_filters']         = [];
    $GLOBALS['wap_test_fail_options_of_blog'] = 0;
    $GLOBALS['wap_test_deleted_meta_keys'] = [];
    $GLOBALS['wpdb']                     = new WapTestUninstallWpdb();
}

class WP_Error
{
    private string $code;

    public function __construct(string $code = '', string $message = '', $data = null)
    {
        $this->code = $code;
    }

    public function get_error_code(): string
    {
        return $this->code;
    }

    public function get_error_message(): string
    {
        return $this->code;
    }
}

class WP_Application_Passwords
{
    public const USERMETA_KEY_APPLICATION_PASSWORDS = '_application_passwords';

    public static function get_user_application_passwords(int $user_id): array
    {
        return $GLOBALS['wap_test_pws'][$user_id] ?? [];
    }

    public static function delete_application_password(int $user_id, string $uuid): bool
    {
        $GLOBALS['wap_test_pws'][$user_id] = array_values(array_filter(
            self::get_user_application_passwords($user_id),
            static function (array $item) use ($uuid): bool {
                return $item['uuid'] !== $uuid;
            }
        ));

        return true;
    }
}

class WP_REST_Request
{
    public string $method;
    public string $route;
    public array $body = [];

    public function __construct(string $method, string $route)
    {
        $this->method = $method;
        $this->route  = $route;
    }

    public function set_body_params(array $params): void
    {
        $this->body = $params;
    }
}

class WapTestRestResponse
{
    private array $data;

    public function __construct(array $data = [])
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

/** Core's "create an Application Password" endpoint, the only REST call AppPasswordManager::provision() makes. */
function rest_do_request(WP_REST_Request $request)
{
    $GLOBALS['wap_test_rest'][] = $request;
    if ('POST' === $request->method && preg_match('#/users/(\d+)/application-passwords$#', $request->route, $m)) {
        $uuid = 'uuid-' . count($GLOBALS['wap_test_rest']);
        $GLOBALS['wap_test_pws'][(int) $m[1]][] = [
            'uuid'    => $uuid,
            'app_id'  => $request->body['app_id'] ?? '',
            'name'    => $request->body['name'] ?? '',
            'created' => time(),
        ];

        return new WapTestRestResponse(['uuid' => $uuid, 'password' => 'plain-' . $uuid]);
    }

    if ('DELETE' === $request->method && preg_match('#/users/(\d+)/application-passwords/(.+)$#', $request->route, $m)) {
        WP_Application_Passwords::delete_application_password((int) $m[1], $m[2]);
    }

    return new WapTestRestResponse();
}

function get_user_meta(int $user_id, string $key = '', bool $single = false)
{
    return $GLOBALS['wap_test_user_meta'][$user_id][$key] ?? '';
}

function update_user_meta(int $user_id, string $key, $value): bool
{
    $GLOBALS['wap_test_user_meta'][$user_id][$key] = $value;

    return true;
}

function add_user_meta(int $user_id, string $key, $value, bool $unique = false)
{
    if ($unique && isset($GLOBALS['wap_test_user_meta'][$user_id][$key])) {
        return false;
    }
    $GLOBALS['wap_test_user_meta'][$user_id][$key] = $value;

    return 1;
}

function metadata_exists(string $type, int $user_id, string $key): bool
{
    return isset($GLOBALS['wap_test_user_meta'][$user_id][$key]);
}

function delete_user_meta(int $user_id, string $key, $value = ''): bool
{
    unset($GLOBALS['wap_test_user_meta'][$user_id][$key]);

    return true;
}

/** As core: with $delete_all, an object id of 0 and an empty value, every user's row of the key goes. */
function delete_metadata(string $type, int $object_id, string $key, $value = '', bool $delete_all = false): bool
{
    $GLOBALS['wap_test_deleted_meta_keys'][] = $key;
    foreach (array_keys($GLOBALS['wap_test_user_meta']) as $user_id) {
        unset($GLOBALS['wap_test_user_meta'][$user_id][$key]);
    }

    return true;
}

function get_transient(string $name)
{
    $blog = (int) $GLOBALS['wap_test_blog_id'];

    return $GLOBALS['wap_test_blog_options'][$blog]['_transient_' . $name] ?? false;
}

function set_transient(string $name, $value, int $ttl = 0): bool
{
    $blog = (int) $GLOBALS['wap_test_blog_id'];
    $GLOBALS['wap_test_blog_options'][$blog]['_transient_' . $name]                  = $value;
    $GLOBALS['wap_test_blog_options'][$blog]['_transient_timeout_' . $name]          = time() + $ttl;

    return true;
}

/** As core: the timeout row only goes when the value row existed. */
function delete_transient(string $name): bool
{
    $blog = (int) $GLOBALS['wap_test_blog_id'];
    if (!isset($GLOBALS['wap_test_blog_options'][$blog]['_transient_' . $name])) {
        return false;
    }
    unset(
        $GLOBALS['wap_test_blog_options'][$blog]['_transient_' . $name],
        $GLOBALS['wap_test_blog_options'][$blog]['_transient_timeout_' . $name]
    );

    return true;
}

// WP-Cron, one table per site: $GLOBALS['wap_test_blog_cron'][blog_id]["hook|json(args)"] = timestamp.
function wp_next_scheduled(string $hook, array $args = [])
{
    return $GLOBALS['wap_test_blog_cron'][(int) $GLOBALS['wap_test_blog_id']][$hook . '|' . json_encode($args)] ?? false;
}

function wp_schedule_event(int $timestamp, string $recurrence, string $hook, array $args = []): bool
{
    $GLOBALS['wap_test_blog_cron'][(int) $GLOBALS['wap_test_blog_id']][$hook . '|' . json_encode($args)] = $timestamp;
    return true;
}

function wp_clear_scheduled_hook(string $hook, array $args = []): int
{
    unset($GLOBALS['wap_test_blog_cron'][(int) $GLOBALS['wap_test_blog_id']][$hook . '|' . json_encode($args)]);
    return 0;
}

function get_sites(array $args = []): array
{
    $sites = $GLOBALS['wap_test_sites'];
    $GLOBALS['wap_test_site_log'][] = ['get_sites', (int) ($args['offset'] ?? 0), (int) ($args['number'] ?? 0)];

    return array_slice($sites, (int) ($args['offset'] ?? 0), (int) ($args['number'] ?? count($sites)));
}

function switch_to_blog(int $blog_id): bool
{
    $GLOBALS['wap_test_site_log'][]   = ['switch', $blog_id];
    $GLOBALS['wap_test_blog_stack'][] = [(int) $GLOBALS['wap_test_blog_id'], $GLOBALS['wpdb']->prefix];
    $GLOBALS['wap_test_blog_id']      = $blog_id;
    $GLOBALS['wpdb']->prefix          = 1 === $blog_id ? 'wp_' : 'wp_' . $blog_id . '_';

    return true;
}

function restore_current_blog(): bool
{
    $GLOBALS['wap_test_site_log'][] = ['restore'];
    [$blog_id, $prefix]             = array_pop($GLOBALS['wap_test_blog_stack']) ?? [1, 'wp_'];
    $GLOBALS['wap_test_blog_id']    = $blog_id;
    $GLOBALS['wpdb']->prefix        = $prefix;

    return true;
}

function sanitize_key(string $key): string
{
    return preg_replace('/[^a-z0-9_\-]/', '', strtolower($key));
}

function sanitize_text_field(string $value): string
{
    return trim(strip_tags($value));
}

function __(string $text, string $domain = 'default'): string
{
    return $text;
}

function apply_filters(string $hook, $value, ...$args)
{
    $callback = $GLOBALS['wap_test_filters'][$hook] ?? null;

    return is_callable($callback) ? $callback($value, ...$args) : $value;
}

function wp_is_application_passwords_available(): bool
{
    return true;
}

wap_test_reset_wordpress();
