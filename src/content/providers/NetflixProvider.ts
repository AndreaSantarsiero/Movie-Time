import { AbstractVideoProvider } from "./AbstractVideoProvider";



// Define the Netflix API types we expect
interface NetflixPlayerAPI {
    videoPlayer: {
        getAllPlayerSessionIds: () => string[];
        getVideoPlayerBySessionId: (id: string) => NetflixVideoPlayer;
    }
}


interface NetflixVideoPlayer {
    getDuration: () => number;
    getCurrentTime: () => number;    // returns ms
    getSegmentTime: () => number | null; // returns ms or null
    play: () => void;
    pause: () => void;
    seek: (timeMs: number) => void;
    isPaused: () => boolean;
    getBusy: () => boolean; // often indicates buffering
}



/**
 * Netflix Provider
 * Hybrid Implementation: Uses Netflix API matched with DOM Video Element
 */
export class NetflixProvider extends AbstractVideoProvider {

    private skipObserver: MutationObserver | null = null;

    constructor() {
        super();
    }


    override start(): void {
        this.initSkipObserver();
    }


    get name(): string {
        return "netflix";
    }


    isApplicable(): boolean {
        return window.location.hostname.includes("netflix.com");
    }


    private getNetflixAPI(): NetflixPlayerAPI | null {
        try {
            return (window as any).netflix?.appContext?.state?.playerApp?.getAPI?.() || null;
        } catch (e) {
            return null;
        }
    }


    getContentInfo() {
        // Netflix URL format: /watch/<id>
        const match = location.pathname.match(/\/watch\/(\d+)/);
        const contentId = match?.[1] ?? null;

        // Prefer DOM duration as it drives the matching
        const video = this.getVideoElement();
        const duration = video && Number.isFinite(video.duration) && video.duration > 0
            ? video.duration
            : null;

        const title = document.title?.trim() || "Netflix Video";

        return { contentId, title, duration };
    }



    /**
     * Attempts to find the Netflix player session that matches the duration of the visible video element
     */
    private getPlayer(): NetflixVideoPlayer | null {
        // 1. Get the robustly scored DOM video
        const video = this.getVideoElement();
        if (!video) return null;

        // 2. Get API
        const api = this.getNetflixAPI();
        if (!api || !api.videoPlayer) return null;

        try {
            const sessionIds = api.videoPlayer.getAllPlayerSessionIds?.() || [];

            // 3. Iterate all sessions to find one matching the target video duration
            for (const id of sessionIds) {
                const p = api.videoPlayer.getVideoPlayerBySessionId(id);
                if (!p) continue;

                const durMs = p.getDuration();
                if (!Number.isFinite(durMs)) continue;

                // Check if durations match (within 2s tolerance)
                if (Math.abs(durMs - video.duration * 1000) < 2000) {
                    return p;
                }
            }
        } catch (e) {
            console.warn("[NetflixProvider] Error getting matching player session", e);
        }

        return null;
    }


    play(): void {
        if (this.isAdPlaying()) {
            console.log("[NetflixProvider] Ad playing, ignoring play");
            return;
        }
        const player = this.getPlayer();
        if (player) {
            try {
                player.play();
            } catch (e) {
                console.warn("[NetflixProvider] player.play() failed", e);
            }
        } else {
            super.play();
        }
    }


    pause(): void {
        if (this.isAdPlaying()) {
            console.log("[NetflixProvider] Ad playing, ignoring pause");
            return;
        }
        const player = this.getPlayer();
        if (player) {
            try {
                player.pause();
            } catch (e) {
                console.warn("[NetflixProvider] player.pause() failed", e);
            }
        } else {
            super.pause();
        }
    }


    seek(timeSec: number): void {
        if (this.isAdPlaying()) {
            console.log("[NetflixProvider] Ad playing, ignoring seek");
            return;
        }
        const player = this.getPlayer();
        if (!player) {
            // Avoid mutating video.currentTime directly on Netflix when the API session
            // is unavailable (e.g. during ad/DRM transitions), as it can trigger player reloads.
            console.warn("[NetflixProvider] No matching player session, skipping seek");
            return;
        }
        try {
            player.seek(timeSec * 1000);
        } catch (e) {
            console.warn("[NetflixProvider] player.seek() failed", e);
        }
    }


    setPlaybackRate(rate: number): void {
        if (this.isAdPlaying()) return;
        const video = this.getVideoElement();
        if (!video || video.playbackRate === rate) return;
        try {
            video.playbackRate = rate;
        } catch (e) {
            console.warn("[NetflixProvider] Failed to set playbackRate", e);
        }
    }


    getTime(): number {
        const player = this.getPlayer();
        if (player) {
            const segTime = player.getSegmentTime();
            const rawTime = (typeof segTime === 'number') ? segTime : player.getCurrentTime();
            return rawTime / 1000;
        }
        return super.getTime();
    }


    getDuration(): number {
        const player = this.getPlayer();
        if (player) {
            return player.getDuration() / 1000;
        }
        return super.getDuration();
    }


    isPaused(): boolean {
        const player = this.getPlayer();
        if (player) {
            return player.isPaused();
        }
        return super.isPaused();
    }


    isBuffering(): boolean {
        const player = this.getPlayer();
        if (player) {
            return player.getBusy() === true;
        }
        return super.isBuffering();
    }



    /**
     * Ad & Skip Handling
     */
    isAdPlaying(): boolean {
        const adSelectors = [
            "[data-uia='ads-info']",
            "[data-uia='player-ad-break-overlay']",
            ".watch-video--ads-info",
            ".ad-break-indicator",
            ".ad-interrupting",
        ];

        for (const sel of adSelectors) {
            if (this.isVisible(document.querySelector(sel))) {
                return true;
            }
        }
        return false;
    }


    private initSkipObserver() {
        if (this.skipObserver) return;

        const target = document.body || document.documentElement;
        if (!target) return;

        this.skipObserver = new MutationObserver((mutations) => {
            for (const m of mutations) {
                if (m.addedNodes.length > 0) {
                    this.trySkipButtons();
                }
            }
        });

        this.skipObserver.observe(target, { childList: true, subtree: true });
    }


    private trySkipButtons() {
        const selectors = [
            ".skip-credits > a",
            ".button-nfplayerSkipIntro",
            "[data-uia='player-skip-intro']",
            "[data-uia='player-skip-recap']"
        ];

        for (const sel of selectors) {
            const btn = document.querySelector(sel);
            if (btn instanceof HTMLElement) {
                console.log("[NetflixProvider] Clicking skip button:", sel);
                btn.click();
            }
        }
    }
}
