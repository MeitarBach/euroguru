
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { auth } from '../lib/auth';
import { AuthContext } from './authContext';
import AuthModal from '../components/AuthModal';
import { track, identify } from '../lib/analytics';

/**
 * Session state for the whole app, plus the one sign-in modal.
 *
 * The modal lives here rather than in App.jsx because two separate surfaces raise it -
 * the sidebar on desktop, the header on phones - and it follows the shape
 * PlayerDetailProvider already established: the provider owns the dialog, consumers
 * get an opener. Nothing else has to thread state.
 *
 * Deliberately not a gate. Children render whether or not anyone is signed in, because
 * most of EuroGuru is free; signing in is what will unlock the paid parts later, not
 * what grants entry.
 */
export function AuthProvider({ children }) {
    const [session, setSession] = useState(null);
    const [open, setOpen] = useState(false);
    // What the user was reaching for when a gate raised the modal, so it can say
    // "See all 20 picks" instead of a generic welcome. Null from the sidebar button.
    const [reason, setReason] = useState(null);
    // Only ever true while a configured client is still reporting its first session.
    const [loading, setLoading] = useState(Boolean(auth));

    // Who was signed in before the latest auth event, so a sign-in is counted once:
    // auth-js re-emits SIGNED_IN when a tab regains focus, which is not a new sign-in.
    const prevUserId = useRef(undefined);

    useEffect(() => {
        if (!auth) return;

        // One subscription does both jobs: auth-js emits INITIAL_SESSION on
        // subscribe, which seeds the state, and every later change keeps it current.
        // A separate getSession() call would race this one for no benefit.
        const { data } = auth.onAuthStateChange((event, next) => {
            const user = next?.user ?? null;
            identify(user);
            if (event === 'SIGNED_IN' && user && prevUserId.current === null) {
                // Also covers the return from Google's sign-in page and from an email
                // confirmation link. A first sign-in within minutes of the account being
                // made is the signup itself.
                const method = user.app_metadata?.provider ?? 'email';
                const fresh = Date.now() - new Date(user.created_at).getTime() < 15 * 60 * 1000;
                track(fresh ? 'signed_up' : 'signed_in', { method });
            }
            prevUserId.current = user?.id ?? null;
            setSession(next);
            setLoading(false);
        });

        return () => data.subscription.unsubscribe();
    }, []);

    // Called straight from onClick too, so anything that is not a string - a click
    // event - counts as no reason.
    const openAuth = useCallback((why) => {
        const r = typeof why === 'string' ? why : null;
        track('auth_modal_opened', { reason: r ?? 'account button' });
        setReason(r);
        setOpen(true);
    }, []);
    const closeAuth = useCallback(() => setOpen(false), []);

    const signIn = useCallback(async (email, password) => {
        if (!auth) return { error: new Error('Authentication is not configured.') };
        const { error } = await auth.signInWithPassword({ email, password });
        if (error) track('sign_in_failed', { method: 'email' });
        return { error };
    }, []);

    const signUp = useCallback(async (email, password) => {
        if (!auth) return { error: new Error('Authentication is not configured.') };
        const { data, error } = await auth.signUp({ email, password });
        track('signup_submitted', { method: 'email', ok: !error, needs_confirmation: !error && !data?.session });
        // With "Confirm email" off, signUp returns a session and you are in. With it on
        // it returns a user and no session, and nothing happens until a link is clicked.
        // Reporting which one happened is what lets the modal say so instead of looking
        // like it silently failed.
        return { error, needsConfirmation: !error && !data?.session };
    }, []);

    const signInWithGoogle = useCallback(async () => {
        if (!auth) return { error: new Error('Authentication is not configured.') };
        const { error } = await auth.signInWithOAuth({
            provider: 'google',
            // Back to wherever the app is actually running, so this works unchanged on
            // localhost, on a preview deployment and in production. Each origin still
            // has to be listed in Supabase's redirect allow-list to be accepted.
            options: { redirectTo: window.location.origin },
        });
        return { error };
    }, []);

    const signOut = useCallback(async () => {
        if (!auth) return { error: null };
        track('signed_out');
        const { error } = await auth.signOut();
        return { error };
    }, []);

    // Memoised so consumers do not all re-render whenever the modal opens or shuts.
    const value = useMemo(() => ({
        session,
        user: session?.user ?? null,
        loading,
        available: Boolean(auth),
        openAuth,
        closeAuth,
        signIn,
        signUp,
        signInWithGoogle,
        signOut,
    }), [session, loading, openAuth, closeAuth, signIn, signUp, signInWithGoogle, signOut]);

    return (
        <AuthContext.Provider value={value}>
            {children}
            {open && <AuthModal reason={reason} onClose={closeAuth} />}
        </AuthContext.Provider>
    );
}
