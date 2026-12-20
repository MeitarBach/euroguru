import posthog from 'posthog-js';

/**
 * Product analytics (PostHog), behind one small module.
 *
 * Every view calls `track()` and never imports posthog-js itself, so turning analytics
 * off - or swapping the vendor - is a change to this file only.
 *
 * Off on any host but the production site: localhost, `vite preview` and Vercel preview
 * deployments send nothing, so the numbers are real visitors only.
 *
 * Requests go to /ingest on our own domain (see vercel.json), which forwards them to
 * PostHog. Ad blockers drop requests to posthog.com, and EuroLeague fans run a lot of
 * ad blockers; first-party requests get through.
 */

// The EuroGuru project's token. Public by design: it can only send events, never read
// them, and every PostHog snippet ships it in the page. VITE_POSTHOG_KEY overrides it.
const KEY = import.meta.env.VITE_POSTHOG_KEY ?? 'phc_vYNCLNFecyF4eiviToEmWUtpfGPqAYKe7KQbmLBSgkJt';
const HOST = import.meta.env.VITE_POSTHOG_HOST ?? '/ingest';
const UI_HOST = import.meta.env.VITE_POSTHOG_UI_HOST ?? 'https://us.posthog.com';
const PROD_HOSTS = ['eurogurufantasy.com', 'www.eurogurufantasy.com'];

// VITE_POSTHOG_DEBUG=1 in .env.local tracks from localhost too, for checking events.
const debug = import.meta.env.DEV && import.meta.env.VITE_POSTHOG_DEBUG === '1';

export const analyticsOn = Boolean(KEY)
    && typeof window !== 'undefined'
    && (PROD_HOSTS.includes(window.location.hostname) || debug);

if (analyticsOn) {
    posthog.init(KEY, {
        api_host: HOST,
        ui_host: UI_HOST,
        defaults: '2026-08-30',
        // Anonymous visitors get a profile too: most of EuroGuru is used signed out, and
        // "how many people use it" has to count them.
        person_profiles: 'always',
        capture_exceptions: true,
        session_recording: {
            // Typed text (passwords, emails, chat) never leaves the browser.
            maskAllInputs: true,
        },
        debug,
        // Headless browsers used to test locally look like bots and would be dropped.
        opt_out_useragent_filter: debug,
    });
}

/** Record that something happened. A no-op when analytics is off. */
export function track(event, properties) {
    if (!analyticsOn) return;
    posthog.capture(event, properties);
}

/**
 * Tie this browser's events to a signed-in account, or forget it on sign-out.
 *
 * Called on every auth change. The anonymous history before sign-in is merged into
 * the account, so a visitor who browsed for a week and then signed up keeps that week.
 */
export function identify(user) {
    if (!analyticsOn) return;
    if (user) {
        if (posthog.get_distinct_id() === user.id) return;
        posthog.identify(user.id, {
            email: user.email,
            signup_method: user.app_metadata?.provider,
            signed_up_at: user.created_at,
        });
    } else if (posthog._isIdentified?.()) {
        posthog.reset();
    }
}

/**
 * Properties sent with every later event - the tab the visitor is on, so a click or an
 * error can be grouped by where it happened.
 */
export function setContext(properties) {
    if (!analyticsOn) return;
    posthog.register(properties);
}
