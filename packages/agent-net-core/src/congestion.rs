const STARTUP_GAIN: u64 = 2885;
const DRAIN_GAIN: u64 = 347;
const CWND_GAIN: u64 = 2000;
const WINDOW_LIMITED_CWND_CAP: u64 = 2000;
const SPARE_WINDOW_CLEAN_ROUNDS: u32 = 2;
const ROOM_RATIO_NUMERATOR: u64 = 21;
const ROOM_RATIO_DENOMINATOR: u64 = 20;
const PROBE_CYCLE: [u64; 8] = [1250, 750, 1000, 1000, 1000, 1000, 1000, 1000];
const LOW_QUEUE_CWND_GAIN: u64 = 1250;
const LOW_QUEUE_STARTUP_GAIN: u64 = 1350;
const LOW_QUEUE_CRUISE_GAIN: u64 = 970;
const LOW_QUEUE_PROBE_GAIN: u64 = 1050;
const LOW_QUEUE_PROBE_MAX_GAIN: u64 = 1250;
const ACK_AGGREGATION_WINDOW_ROUNDS: u32 = 5;
const ACK_EPOCH_RESET_BYTES: u64 = 1 << 30;
const PROBE_STREAK_STEP: u64 = 250;
const PROBE_STREAK_MAX_GAIN: u64 = 1500;
const PROBE_PAID_PERMILLE: u64 = 400;
const QUEUED_PROBE_CYCLES: u32 = 8;
const PROBE_VERDICT_PHASE: usize = 2;
const LOW_QUEUE_BOLD_MIN_RTT_US: u64 = 80_000;
const STALL_SILENCE_US: u64 = 60_000;
const STALL_SILENCE_PACKETS: u64 = 8;
const STALL_MAX_ROUNDS: u32 = 8;
const HEADROOM_CRUISE_GAIN: u64 = 900;
const FAIR_BETA: u64 = 700;
const FAIR_UNIT_BYTES: u64 = 1400;
const FAIR_MIN_PACKETS: u64 = 2;
const FAIR_SMALL_WINDOW_DIVISOR: u64 = 64;
const FAIR_SETTLE_ROUNDS: u8 = 2;
const FAIR_K_FACTOR: u64 = 750_000_000;
const RECENT_ROUNDS: usize = 8;
const QUEUE_CHECK_ROUNDS: u8 = 3;
const OWN_QUEUE_DELIVERY_PERMILLE: u64 = 800;

const BW_WINDOW_ROUNDS: usize = 10;
const OUTAGE_HOLD_ROUNDS: u32 = 8;
const MIN_RTT_WINDOW_US: u64 = 10_000_000;
const PROBE_RTT_US: u64 = 200_000;
const FULL_BW_GROWTH: u64 = 1250;
const FULL_BW_ROUNDS: u8 = 3;
const INITIAL_RATE: u64 = 4_000_000;
const FIRST_FLIGHT_RATE: u64 = 16_000_000;
const FIRST_FLIGHT_TRICKLE_RATE: u64 = 250_000;
const FIRST_FLIGHT_TRICKLE_DELAY_US: u64 = 150_000;
const TRAIN_PACING_HEADROOM: u64 = 4;
const TRAIN_BDP_RATIO: u64 = 8;
const PACING_QUANTUM_US: u64 = 1_000;
const PACING_CATCH_UP_US: u64 = 20_000;
const LOW_QUEUE_CATCH_UP_PACKETS: u64 = 2;
const PATH_CHANGE_TIMEOUTS: u32 = 12;
pub(crate) const RECOVERY_TIMEOUTS: u32 = 4;
const SHORT_OUTAGE_CWND_FACTOR: u64 = 4;
const QUEUE_MARGIN_MIN_US: u64 = 4_000;
const QUEUE_MARGIN_MAX_US: u64 = 16_000;
const FOREIGN_MARGIN_MIN_US: u64 = 500;
const ROUND_RTT_SAMPLES: u32 = 8;
const QUEUE_DRAIN_GAIN: u64 = 900;
const PERIOD_MIN_US: u64 = 1_000_000;
const PERIOD_MIN_RTTS: u64 = 8;
const PERIOD_STALE_FACTOR: u64 = 3;
const OUTAGE_SILENCE_RTTS: u64 = 3;
const OUTAGE_SILENCE_MIN_US: u64 = 250_000;
const SEVERE_PERIOD_MIN_US: u64 = 200_000;
const STRONG_EXCESS_LOSS_PPM: u64 = 150_000;
const SUSTAINED_MIN_ROUNDS: u32 = 4;
const SEVERE_PERIOD_MIN_RTTS: u64 = 4;
const EXCESS_LOSS_PPM: u64 = 30_000;
const PERIOD_MIN_CALM_PACKETS: u32 = 16;
const CAP_CONFIRMED_HOLD_US: u64 = 2_000_000;
const CAP_MAX_RAISES: u32 = 4;
const CAP_RELEASE_ROUNDS: u64 = 3;
const WINDOW_LIMITED_GAIN: u64 = 2000;
const WINDOW_ROOM_GAIN: u64 = 8000;
const WINDOW_LIMITED_CALM_GAIN: u64 = 900;
const MAX_RANDOM_LOSS_PPM: u32 = 500_000;
const SATURATED_ROUNDS: u32 = 8;
const SATURATED_FREE_LOSS_PPM: u64 = 160_000;
const SATURATED_MAX_COMPENSATION_PPM: u64 = 200_000;
fn saturated_compensation(random_ppm: u64) -> u64 {
    (random_ppm.saturating_sub(SATURATED_FREE_LOSS_PPM) * 5 / 4).min(SATURATED_MAX_COMPENSATION_PPM)
}
const CALM_SAMPLE_WINDOW: u32 = 512;
const CALM_SAMPLE_FLOOR: u32 = 64;
const OVERFLOW_EXCESS_PPM: i64 = 15_000;
const OVERFLOW_MEMORY_US: u64 = 3_000_000;
const CYCLE_RTTS: u64 = PROBE_CYCLE.len() as u64;
const OVERFLOW_DECAY_MAX: u64 = 32;
const OVERFLOW_DECAY_MIN: u64 = 2;
const OVERFLOW_SCALE: u64 = 1024;
const OVERFLOW_DISPERSION_SMOOTHING: i64 = 16;
const OVERFLOW_MIN_CYCLES: u32 = 8;
const OVERFLOW_MIN_CALM_PACKETS: u32 = 4;
const OVERFLOW_MIN_CRUISE_PACKETS: u32 = 16;
const COMPENSATION_CUT: u64 = 750;
const COMPENSATION_RESTORE_US: u64 = 3_000_000;
const DELIVERY_ROUNDS: usize = 4;
const FIRST_CALM_ROUND: u32 = 2;
const WINDOW_DELIVERY_PERCENT: u64 = 85;
const PROBE_EXCESS_LOSS_PPM: u64 = 30_000;
const GENTLE_PROBE_GAIN: u64 = 1100;
const GENTLE_PROBES: u32 = 8;
const PROBE_MIN_PACKETS: u64 = 8;
const PROBE_LOSS_RTTS: u64 = 2;
const SKIP_CALM_MAX_LOSS_PPM: u64 = 100_000;

#[derive(Clone, Copy, Default)]
struct PhaseTally {
    cycle: u32,
    calm_packets: u32,
    calm_losses: u32,
    cruise_packets: u32,
    cruise_losses: u32,
}

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Startup,
    Drain,
    ProbeBw,
    ProbeRtt,
}

pub(crate) struct RateSample {
    pub(crate) delivery_rate: u64,
    pub(crate) rtt_us: u64,
    pub(crate) prior_delivered: u64,
    pub(crate) app_limited: bool,
    pub(crate) app_idle: bool,
    pub(crate) send_span_us: u64,
    pub(crate) train: bool,
}

const MIN_LIMITER_EVIDENCE_RATE: u64 = 1_000;

pub(crate) struct Bbr {
    mode: Mode,
    min_cwnd: u64,
    max_cwnd: u64,
    initial_cwnd: u64,
    initial_rate: u64,
    probe_sender_limited: bool,
    low_queue: bool,
    app_idle_estimate: bool,
    bw_samples: [u64; BW_WINDOW_ROUNDS],
    round: usize,
    next_round_delivered: u64,
    round_start_delivered: u64,
    round_started_at: u64,
    round_rates: [u64; DELIVERY_ROUNDS],
    busy_round_rates: [u64; DELIVERY_ROUNDS],
    round_idle: bool,
    probe_bw_rounds: u32,
    round_count: u64,
    round_loss_ppm: [u64; 2],
    probe_lost: u64,
    probe_total: u64,
    gentle_probes: u32,
    round_lost: u64,
    btl_bw: u64,
    min_rtt_us: u64,
    min_rtt_at: u64,
    full_bw: u64,
    full_bw_rounds: u8,
    filled_pipe: bool,
    cycle_index: usize,
    cycle_started: u64,
    probe_rtt_until: u64,
    next_send_at: u64,
    random_loss_ppm: u32,
    calm_samples: u32,
    calm_losses: u32,
    window_limited: bool,
    window_hit: bool,
    window_hit_last_round: bool,
    recovering: bool,
    long_outage: bool,
    clean_rounds: u32,
    outage_rounds: u32,
    round_min_rtt_us: u64,
    round_rtt_samples: u32,
    last_round_min_rtt_us: u64,
    round_loaded: bool,
    last_round_loaded: bool,
    recent_round_rtts: [u64; RECENT_ROUNDS],
    recent_round_index: usize,
    queue_check_rounds: u8,
    queue_check_rtt: u64,
    calm_watch: bool,
    calm_entry_queue_us: u64,
    foreign_queue: bool,
    phase_cycle: u32,
    phase_tallies: [PhaseTally; 2],
    compare_calm_packets: u64,
    compare_calm_losses: u64,
    compare_cruise_packets: u64,
    compare_cruise_losses: u64,
    observed_variance: i64,
    expected_variance: i64,
    compared_cycles: u32,
    overflowing: bool,
    compensation: u64,
    fair_packet: u64,
    fair_cwnd: u64,
    fair_w_max: u64,
    fair_epoch: u64,
    fair_settle_rounds: u8,
    fair_round_lost: u64,
    rate_limits_found: u64,
    pacing_behind: bool,
    saturated_rounds: u32,
    rate_cap: u64,
    rate_cap_until: u64,
    rate_cap_confirmed: bool,
    rate_cap_raises: u32,
    rate_cap_round: u64,
    period_started: u64,
    period_delivered: u64,
    period_lost: u64,
    period_idle: bool,
    period_outage: bool,
    period_rounds: u32,
    period_unsettled: bool,
    period_startup: bool,
    period_lossy_rounds: u32,
    last_ack_at: u64,
    period_calm_packets: u32,
    period_calm_lost: u32,
    last_period_rate: u64,
    train_start: Option<(u64, u64)>,
    first_flight_sent: u64,
    backlog_measured: bool,
    burst_train_sent: u64,
    burst_train_at: u64,
    train_bottleneck: u64,
    rtt_avg_us: u64,
    rtt_jitter_us: u64,
    idle_rtt_excess_us: u64,
    idle_rtt_samples: u32,
    last_rtt_us: u64,
    aggregation_delivered: u64,
    ack_epoch_at: u64,
    ack_epoch_acked: u64,
    extra_acked: [u64; 3],
    extra_acked_rounds: u32,
    extra_acked_index: usize,
    round_sent: u64,
    round_send_rates: [u64; 2],
    low_queue_probe_step: u64,
    low_queue_probe_bw: u64,
    probe_streak: u32,
    probe_base_bw: u64,
    probe_base_gain: u64,
    queued_probes: u32,
    round_stalled: bool,
    last_round_stalled: bool,
    stalled_rounds: u32,
}

impl Bbr {
    pub(crate) fn new(initial_cwnd: u64, min_cwnd: u64, max_cwnd: u64, initial_rate: Option<u64>, probe_sender_limited: bool) -> Self {
        Self {
            mode: Mode::Startup,
            min_cwnd,
            max_cwnd,
            initial_cwnd,
            initial_rate: initial_rate.unwrap_or(INITIAL_RATE),
            probe_sender_limited,
            low_queue: false,
            app_idle_estimate: false,
            bw_samples: [0; BW_WINDOW_ROUNDS],
            round: 0,
            next_round_delivered: 0,
            round_start_delivered: 0,
            round_started_at: 0,
            round_rates: [0; DELIVERY_ROUNDS],
            busy_round_rates: [0; DELIVERY_ROUNDS],
            round_idle: false,
            probe_bw_rounds: 0,
            round_count: 0,
            round_loss_ppm: [0; 2],
            probe_lost: 0,
            probe_total: 0,
            gentle_probes: 0,
            round_lost: 0,
            btl_bw: 0,
            min_rtt_us: 0,
            min_rtt_at: 0,
            full_bw: 0,
            full_bw_rounds: 0,
            filled_pipe: false,
            cycle_index: 0,
            cycle_started: 0,
            probe_rtt_until: 0,
            next_send_at: 0,
            random_loss_ppm: 0,
            calm_samples: 0,
            calm_losses: 0,
            window_limited: false,
            window_hit: false,
            window_hit_last_round: false,
            recovering: false,
            long_outage: false,
            clean_rounds: 0,
            outage_rounds: 0,
            round_min_rtt_us: u64::MAX,
            round_rtt_samples: 0,
            last_round_min_rtt_us: u64::MAX,
            round_loaded: false,
            last_round_loaded: false,
            recent_round_rtts: [u64::MAX; RECENT_ROUNDS],
            recent_round_index: 0,
            queue_check_rounds: 0,
            queue_check_rtt: 0,
            calm_watch: false,
            calm_entry_queue_us: 0,
            foreign_queue: false,
            phase_cycle: 0,
            phase_tallies: [PhaseTally::default(); 2],
            compare_calm_packets: 0,
            compare_calm_losses: 0,
            compare_cruise_packets: 0,
            compare_cruise_losses: 0,
            observed_variance: 0,
            expected_variance: 0,
            compared_cycles: 0,
            overflowing: false,
            compensation: 1000,
            fair_packet: 0,
            fair_cwnd: 0,
            fair_w_max: 0,
            fair_epoch: 0,
            fair_settle_rounds: 0,
            fair_round_lost: 0,
            rate_limits_found: 0,
            pacing_behind: false,
            saturated_rounds: 0,
            rate_cap: 0,
            rate_cap_until: 0,
            rate_cap_confirmed: false,
            rate_cap_raises: 0,
            rate_cap_round: 0,
            period_started: 0,
            period_delivered: 0,
            period_lost: 0,
            period_idle: false,
            period_outage: false,
            period_rounds: 0,
            period_unsettled: false,
            period_startup: false,
            period_lossy_rounds: 0,
            last_ack_at: 0,
            period_calm_packets: 0,
            period_calm_lost: 0,
            last_period_rate: 0,
            train_start: None,
            first_flight_sent: 0,
            backlog_measured: false,
            burst_train_sent: 0,
            burst_train_at: 0,
            train_bottleneck: 0,
            rtt_avg_us: 0,
            rtt_jitter_us: 0,
            idle_rtt_excess_us: 0,
            idle_rtt_samples: 0,
            last_rtt_us: 0,
            aggregation_delivered: 0,
            ack_epoch_at: 0,
            ack_epoch_acked: 0,
            extra_acked: [0; 3],
            extra_acked_rounds: 0,
            extra_acked_index: 0,
            round_sent: 0,
            round_send_rates: [0; 2],
            low_queue_probe_step: LOW_QUEUE_PROBE_GAIN - 1000,
            low_queue_probe_bw: 0,
            probe_streak: 0,
            probe_base_bw: 0,
            probe_base_gain: 1000,
            queued_probes: 0,
            round_stalled: false,
            last_round_stalled: false,
            stalled_rounds: 0,
        }
    }

    fn path_rate(&self) -> u64 {
        let random = self.random_loss_ppm.min(MAX_RANDOM_LOSS_PPM) as u64;
        let random = if self.saturated_rounds >= SATURATED_ROUNDS { saturated_compensation(random) } else { random };
        let compensated = random * self.compensation / 1000;
        let kept = 1_000_000 - compensated;
        let rate = self.btl_bw.saturating_mul(1_000_000) / kept;
        if self.rate_cap > 0 { rate.min(self.rate_cap) } else { rate }
    }

    pub(crate) fn rate_cap(&self) -> u64 {
        self.rate_cap
    }

    pub(crate) fn rate_limits_found(&self) -> u64 {
        self.rate_limits_found
    }

    pub(crate) fn is_starting(&self) -> bool {
        self.mode == Mode::Startup
    }

    pub(crate) fn set_low_queue(&mut self, active: bool) {
        self.low_queue = active;
    }

    pub(crate) fn window_bound_path(&self) -> bool {
        self.btl_bw > 0 && self.bdp().saturating_mul(2) >= self.max_cwnd
    }

    pub(crate) fn window_is_the_limit(&self) -> bool {
        self.btl_bw > 0 && self.bdp().saturating_mul(10) >= self.max_cwnd.saturating_mul(9)
    }

    pub(crate) fn window_has_room(&self) -> bool {
        self.mode == Mode::ProbeBw
            && self.btl_bw > 0
            && self.bdp().saturating_mul(ROOM_RATIO_DENOMINATOR) >= self.max_cwnd.saturating_mul(ROOM_RATIO_NUMERATOR)
            && !self.queue_is_building()
    }

    fn cycle_gain(&self) -> u64 {
        if self.cycle_index == 0 && self.probes_boldly() && self.queued_probes == 0 {
            (PROBE_CYCLE[0] + PROBE_STREAK_STEP * self.probe_streak as u64).min(PROBE_STREAK_MAX_GAIN)
        } else if self.cycle_index == 0 && self.low_queue {
            1000 + self.low_queue_probe_step
        } else if self.cycle_index == 0 && self.gentle_probes > 0 {
            GENTLE_PROBE_GAIN
        } else {
            PROBE_CYCLE[self.cycle_index]
        }
    }

    fn arrivals_stalled(&self) -> bool {
        self.stalled_rounds <= STALL_MAX_ROUNDS && (self.round_stalled || self.last_round_stalled)
    }

    fn delivery_was_held(&self, silence_us: u64, rtt_us: u64) -> bool {
        silence_us >= STALL_SILENCE_US
            && self.min_rtt_us > 0
            && rtt_us >= self.min_rtt_us + silence_us / 2
            && self.btl_bw.saturating_mul(silence_us) / 1_000_000 >= STALL_SILENCE_PACKETS * FAIR_UNIT_BYTES
    }

    fn probes_boldly(&self) -> bool {
        self.gentle_probes == 0
            && (!self.low_queue || self.min_rtt_us >= LOW_QUEUE_BOLD_MIN_RTT_US)
    }

    fn probe_loss_excessive(&self) -> bool {
        self.probe_total >= PROBE_MIN_PACKETS
            && self.probe_lost * 1_000_000 / self.probe_total
                > (self.random_loss_ppm as u64).saturating_mul(2).saturating_add(PROBE_EXCESS_LOSS_PPM)
    }

    fn judge_probe(&mut self) {
        let queued = self.queue_is_building() && !self.arrivals_stalled();
        if queued {
            self.queued_probes = QUEUED_PROBE_CYCLES;
        }
        let target = 1000 + (self.probe_base_gain - 1000) * PROBE_PAID_PERMILLE / 1000;
        let paid = self.queued_probes == 0
            && self.probe_base_bw > 0
            && self.rate_cap == 0
            && self.probes_boldly()
            && !self.overflowing
            && !self.probe_loss_excessive()
            && self.btl_bw.saturating_mul(1000) >= self.probe_base_bw.saturating_mul(target);
        if paid {
            self.probe_streak += 1;
            self.cycle_index = 0;
        } else {
            self.probe_streak = 0;
        }
    }

    fn advance_cycle(&mut self, now_us: u64, keep_calm_verdict: bool) {
        if keep_calm_verdict {
            self.finish_calm_watch();
        } else {
            self.calm_watch = false;
        }
        self.cycle_index = (self.cycle_index + 1) % PROBE_CYCLE.len();
        let wrapped = self.cycle_index == 0;
        if self.cycle_index == PROBE_VERDICT_PHASE {
            self.judge_probe();
        }
        if PROBE_CYCLE[self.cycle_index] < 1000 {
            self.start_calm_watch();
        }
        if self.cycle_index == 0 {
            self.start_probe_cycle(wrapped);
        }
        self.cycle_started = now_us;
    }

    fn start_probe_cycle(&mut self, wrapped: bool) {
        self.gentle_probes = self.gentle_probes.saturating_sub(1);
        if wrapped && self.probe_total >= PROBE_MIN_PACKETS {
            if self.probe_loss_excessive() {
                self.gentle_probes = GENTLE_PROBES;
            }
            self.probe_lost = 0;
            self.probe_total = 0;
        }
        self.queued_probes = self.queued_probes.saturating_sub(1);
        self.escalate_low_queue_probe();
        self.probe_base_bw = self.btl_bw;
        self.probe_base_gain = self.cycle_gain();
    }

    fn escalate_low_queue_probe(&mut self) {
        let step = self.low_queue_probe_step;
        let succeeded = self.low_queue
            && self.low_queue_probe_bw > 0
            && self.gentle_probes == 0
            && !self.queue_is_building()
            && self.btl_bw.saturating_mul(1000) >= self.low_queue_probe_bw.saturating_mul(1000 + step * 6 / 10);
        self.low_queue_probe_step = if succeeded { (step * 2).min(LOW_QUEUE_PROBE_MAX_GAIN - 1000) } else { LOW_QUEUE_PROBE_GAIN - 1000 };
        self.low_queue_probe_bw = self.btl_bw;
    }

    pub(crate) fn is_probing_up(&self) -> bool {
        self.mode == Mode::ProbeBw && self.cycle_index == 0
    }

    pub(crate) fn on_probe_outcome(&mut self, lost: bool) {
        self.probe_total += 1;
        self.probe_lost += lost as u64;
    }

    pub(crate) fn round_count(&self) -> u64 {
        self.round_count
    }

    pub(crate) fn window_limited_without_queue(&self) -> bool {
        self.mode == Mode::ProbeBw && self.window_limited && self.rate_cap == 0 && !self.queue_rising()
    }

    pub(crate) fn window_binds(&self) -> bool {
        self.btl_bw.saturating_mul(self.rtt_avg_us) / 1_000_000 * 10 >= self.max_cwnd * 9
    }

    pub(crate) fn queue_rising(&self) -> bool {
        let floor = if self.round_rtt_samples >= ROUND_RTT_SAMPLES { self.round_min_rtt_us } else { self.last_round_min_rtt_us };
        let margin = (self.min_rtt_us / 16).max(200);
        floor != u64::MAX && floor >= self.min_rtt_us + margin
    }

    pub(crate) fn is_rate_limited(&self) -> bool {
        self.rate_cap > 0 && self.rate_cap_confirmed
    }

    pub(crate) fn pacing_rate_estimate(&self) -> u64 {
        self.pacing_rate()
    }

    pub(crate) fn on_lost(&mut self, bytes: u64) {
        self.period_lost += bytes;
        self.round_lost += bytes;
    }

    pub(crate) fn on_overtaken(&mut self, bytes: u64) {
        self.fair_round_lost += bytes;
    }

    pub(crate) fn undo_lost(&mut self, bytes: u64) {
        self.period_lost = self.period_lost.saturating_sub(bytes);
        self.round_lost = self.round_lost.saturating_sub(bytes);
        self.fair_round_lost = self.fair_round_lost.saturating_sub(bytes);
    }

    fn sample_period(&mut self, now_us: u64, delivered: u64) {
        if self.min_rtt_us == 0 {
            return;
        }
        let elapsed = now_us.saturating_sub(self.period_started);
        let period_delivered = delivered.saturating_sub(self.period_delivered);
        let severe = self.period_lost > period_delivered && elapsed >= SEVERE_PERIOD_MIN_US.max(SEVERE_PERIOD_MIN_RTTS * self.min_rtt_us);
        let period = PERIOD_MIN_US.max(PERIOD_MIN_RTTS * self.min_rtt_us);
        if !severe && elapsed < period {
            return;
        }
        if elapsed > PERIOD_STALE_FACTOR * period {
            self.period_started = now_us;
            self.period_delivered = delivered;
            self.period_lost = 0;
            self.period_idle = false;
            self.period_outage = false;
            self.period_rounds = 0;
            self.period_lossy_rounds = 0;
            self.period_unsettled = false;
            self.period_startup = false;
            self.period_calm_packets = 0;
            self.period_calm_lost = 0;
            self.last_period_rate = 0;
            return;
        }
        let lost = core::mem::take(&mut self.period_lost);
        let idle = core::mem::take(&mut self.period_idle) | core::mem::take(&mut self.period_outage);
        let calm_packets = core::mem::take(&mut self.period_calm_packets);
        let calm_lost = core::mem::take(&mut self.period_calm_lost);
        self.period_started = now_us;
        self.period_delivered = delivered;
        let total = period_delivered + lost;
        if total == 0 {
            return;
        }
        let loss_ppm = lost.saturating_mul(1_000_000) / total;
        let unmeasured = self.rate_cap == 0 && !severe && self.calm_samples < PERIOD_MIN_CALM_PACKETS;
        let unsettled = core::mem::take(&mut self.period_unsettled);
        let startup = core::mem::take(&mut self.period_startup);
        if unmeasured || idle || self.queue_is_building() || loss_ppm < self.excess_loss_threshold() {
            self.period_rounds = 0;
            self.period_lossy_rounds = 0;
            self.last_period_rate = 0;
            if !self.rate_cap_confirmed {
                self.rate_cap = 0;
            }
            return;
        }
        let rate = period_delivered.saturating_mul(1_000_000) / elapsed;
        if rate == 0 {
            return;
        }
        let lossy_rounds = core::mem::take(&mut self.period_lossy_rounds);
        let rounds = core::mem::take(&mut self.period_rounds);
        let sustained = rounds >= SUSTAINED_MIN_ROUNDS && lossy_rounds.saturating_mul(2) >= rounds;
        let rate_dependent = (calm_lost as u64).saturating_mul(1_000_000) <= loss_ppm.saturating_mul(calm_packets as u64) / 2;
        let strong = sustained && !unsettled && rate_dependent && (severe || !startup) && loss_ppm >= self.excess_loss_threshold().saturating_mul(2).max(STRONG_EXCESS_LOSS_PPM);
        let confirmed = calm_packets >= PERIOD_MIN_CALM_PACKETS && (strong || self.last_period_rate.abs_diff(rate) <= self.last_period_rate / 8);
        self.last_period_rate = rate;
        self.rate_cap_raises = 0;
        self.rate_cap_confirmed = confirmed;
        if !confirmed {
            self.rate_cap = (rate + rate / 2).max(self.btl_bw / 2);
            self.rate_cap_round = self.round_count;
            self.rate_cap_until = now_us + elapsed + elapsed / 4;
            return;
        }
        self.rate_cap = rate;
        self.rate_limits_found += 1;
        self.rate_cap_until = now_us + CAP_CONFIRMED_HOLD_US;
        if self.mode == Mode::Startup {
            self.filled_pipe = true;
            self.mode = Mode::Drain;
        }
        self.bw_samples = [0; BW_WINDOW_ROUNDS];
        self.bw_samples[self.round % BW_WINDOW_ROUNDS] = rate;
        self.btl_bw = rate;
    }

    fn release_unconfirmed_cap(&mut self, now_us: u64, delivered: u64) {
        if self.rate_cap == 0 || self.rate_cap_confirmed {
            return;
        }
        let reached = self.round_rates[..2].iter().all(|&rate| rate.saturating_mul(10) >= self.rate_cap.saturating_mul(9));
        if reached && self.round_count >= self.rate_cap_round + CAP_RELEASE_ROUNDS && self.round_loss_ppm.iter().all(|&loss| loss < self.excess_loss_threshold()) {
            self.rate_cap = 0;
            return;
        }
        let quiet = now_us.saturating_sub(self.period_started) >= SEVERE_PERIOD_MIN_US.max(SEVERE_PERIOD_MIN_RTTS * self.min_rtt_us);
        if !quiet {
            return;
        }
        let total = delivered.saturating_sub(self.period_delivered) + self.period_lost;
        if self.period_lost.saturating_mul(1_000_000) < self.excess_loss_threshold().saturating_mul(total) {
            self.rate_cap = 0;
        }
    }

    fn relax_rate_cap(&mut self, now_us: u64) {
        if self.rate_cap == 0 || now_us < self.rate_cap_until {
            return;
        }
        self.rate_cap_raises += 1;
        if !self.rate_cap_confirmed || self.rate_cap_raises > CAP_MAX_RAISES {
            self.rate_cap = 0;
            return;
        }
        self.rate_cap += self.rate_cap / 8;
        self.rate_cap_until = now_us + CAP_CONFIRMED_HOLD_US;
    }

    fn bdp(&self) -> u64 {
        self.path_rate().saturating_mul(self.base_rtt()) / 1_000_000
    }

    fn update_ack_aggregation(&mut self, now_us: u64, delivered: u64, round_start: bool) {
        let acked = delivered.saturating_sub(self.aggregation_delivered);
        self.aggregation_delivered = delivered;
        if acked == 0 || self.btl_bw == 0 {
            return;
        }
        if round_start {
            self.extra_acked_rounds += 1;
            if self.extra_acked_rounds >= ACK_AGGREGATION_WINDOW_ROUNDS {
                self.extra_acked_rounds = 0;
                self.extra_acked_index = (self.extra_acked_index + 1) % 3;
                self.extra_acked[self.extra_acked_index] = 0;
            }
        }
        let mut expected = self.btl_bw.saturating_mul(now_us.saturating_sub(self.ack_epoch_at)) / 1_000_000;
        if self.ack_epoch_acked <= expected || self.ack_epoch_acked + acked >= ACK_EPOCH_RESET_BYTES {
            self.ack_epoch_acked = 0;
            self.ack_epoch_at = now_us;
            expected = 0;
        }
        self.ack_epoch_acked += acked;
        let extra = self.ack_epoch_acked.saturating_sub(expected);
        let slot = &mut self.extra_acked[self.extra_acked_index];
        *slot = (*slot).max(extra);
    }

    fn extra_acked(&self) -> u64 {
        let i = self.extra_acked_index;
        self.extra_acked[(i + 1) % 3].min(self.extra_acked[(i + 2) % 3]).min(self.bdp())
    }

    fn check_queue_is_ours(&mut self) {
        let floor = self.last_round_min_rtt_us;
        if !self.low_queue || floor == u64::MAX || !self.queue_is_building() {
            self.queue_check_rounds = 0;
            return;
        }
        if self.queue_check_rounds == 0 {
            self.queue_check_rtt = floor;
        }
        self.queue_check_rounds += 1;
        if self.queue_check_rounds >= QUEUE_CHECK_ROUNDS {
            self.queue_check_rounds = 0;
            let delivered = self.round_rates[0].max(self.round_rates[1]);
            let sent = self.round_send_rates[0].min(self.round_send_rates[1]);
            if delivered > 0 && delivered.saturating_mul(1000) < sent.saturating_mul(OWN_QUEUE_DELIVERY_PERMILLE) {
                self.bw_samples = [0; BW_WINDOW_ROUNDS];
                self.bw_samples[self.round % BW_WINDOW_ROUNDS] = delivered;
                self.btl_bw = delivered;
            } else if floor.saturating_mul(32) >= self.queue_check_rtt.saturating_mul(31) {
                self.recent_round_rtts = [floor; RECENT_ROUNDS];
            }
        }
    }

    fn base_rtt(&self) -> u64 {
        if !self.low_queue {
            return self.min_rtt_us;
        }
        let recent = self.recent_round_rtts.iter().copied().min().unwrap_or(u64::MAX);
        if recent == u64::MAX { self.min_rtt_us } else { recent.max(self.min_rtt_us) }
    }

    pub(crate) fn is_below_capacity(&self) -> bool {
        self.mode == Mode::ProbeBw && PROBE_CYCLE[self.cycle_index] < 1000
    }

    fn window_bound_with_room(&self) -> bool {
        let recent = self.round_rates.iter().sum::<u64>() / DELIVERY_ROUNDS as u64;
        let window_rate = self.max_cwnd.saturating_mul(1_000_000) / self.min_rtt_us.max(1);
        self.mode == Mode::ProbeBw
            && self.window_limited
            && self.rate_cap == 0
            && self.window_has_room()
            && self.probe_bw_rounds as usize > DELIVERY_ROUNDS
            && recent.saturating_mul(100) >= window_rate.saturating_mul(WINDOW_DELIVERY_PERCENT)
    }

    pub(crate) fn sends_below_capacity(&self) -> bool {
        (self.is_below_capacity() && (self.probe_bw_rounds >= FIRST_CALM_ROUND || !self.small_window())) || self.window_bound_with_room()
    }

    fn settled_window_limited(&self) -> bool {
        self.mode == Mode::ProbeBw
            && self.window_limited
            && self.is_below_capacity()
            && self.rate_cap == 0
            && self.last_period_rate == 0
            && self.calm_samples >= CALM_SAMPLE_WINDOW / 2
    }

    pub(crate) fn trusts_calm_samples(&self) -> bool {
        self.fair_packet == 0
            && (self.rate_cap == 0 || self.rate_cap_confirmed)
            && (self.low_queue || !self.queue_is_building())
            && !self.overflowing
            && !self.queue_is_foreign()
    }

    pub(crate) fn is_cruising(&self) -> bool {
        self.mode == Mode::ProbeBw && PROBE_CYCLE[self.cycle_index] == 1000 && !self.sends_below_capacity()
    }

    pub(crate) fn phase_cycle(&self) -> u32 {
        self.phase_cycle
    }

    pub(crate) fn on_phase_outcome(&mut self, cycle: u32, calm: bool, lost: bool) {
        let Some(tally) = self.phase_tally(cycle) else { return };
        if calm {
            tally.calm_packets += 1;
            tally.calm_losses += lost as u32;
        } else {
            tally.cruise_packets += 1;
            tally.cruise_losses += lost as u32;
        }
    }

    pub(crate) fn undo_phase_loss(&mut self, cycle: u32, calm: bool) {
        if let Some(tally) = self.phase_tallies.iter_mut().find(|tally| tally.cycle == cycle) {
            if calm {
                tally.calm_losses = tally.calm_losses.saturating_sub(1);
            } else {
                tally.cruise_losses = tally.cruise_losses.saturating_sub(1);
            }
        }
    }

    fn phase_tally(&mut self, cycle: u32) -> Option<&mut PhaseTally> {
        if let Some(index) = self.phase_tallies.iter().position(|tally| tally.cycle == cycle) {
            return Some(&mut self.phase_tallies[index]);
        }
        let oldest = if self.phase_tallies[0].cycle <= self.phase_tallies[1].cycle { 0 } else { 1 };
        if cycle < self.phase_tallies[oldest].cycle {
            return None;
        }
        let finished = core::mem::replace(&mut self.phase_tallies[oldest], PhaseTally { cycle, ..PhaseTally::default() });
        self.compare_phases(finished);
        Some(&mut self.phase_tallies[oldest])
    }

    fn compare_phases(&mut self, tally: PhaseTally) {
        if tally.calm_packets < OVERFLOW_MIN_CALM_PACKETS || tally.cruise_packets < OVERFLOW_MIN_CRUISE_PACKETS {
            return;
        }
        let divisor = (OVERFLOW_MEMORY_US / (CYCLE_RTTS * self.min_rtt_us).max(1)).clamp(OVERFLOW_DECAY_MIN, OVERFLOW_DECAY_MAX);
        let decay = |value: u64| value - value / divisor;
        self.compare_calm_packets = decay(self.compare_calm_packets) + tally.calm_packets as u64 * OVERFLOW_SCALE;
        self.compare_calm_losses = decay(self.compare_calm_losses) + tally.calm_losses as u64 * OVERFLOW_SCALE;
        self.compare_cruise_packets = decay(self.compare_cruise_packets) + tally.cruise_packets as u64 * OVERFLOW_SCALE;
        self.compare_cruise_losses = decay(self.compare_cruise_losses) + tally.cruise_losses as u64 * OVERFLOW_SCALE;
        let rate = |losses: u64, packets: u64| (losses * 1_000_000 / packets.max(1)) as i64;
        let excess = rate(self.compare_cruise_losses, self.compare_cruise_packets) - rate(self.compare_calm_losses, self.compare_calm_packets);
        let pooled = rate(self.compare_calm_losses + self.compare_cruise_losses, self.compare_calm_packets + self.compare_cruise_packets);
        let spread = pooled * (1_000_000 - pooled.min(1_000_000));
        let cycle_excess = rate(tally.cruise_losses as u64, tally.cruise_packets as u64) - rate(tally.calm_losses as u64, tally.calm_packets as u64);
        let cycle_expected = spread / tally.calm_packets as i64 + spread / tally.cruise_packets as i64;
        let deviation = cycle_excess - excess;
        if self.compared_cycles == 0 {
            self.observed_variance = cycle_expected;
            self.expected_variance = cycle_expected;
        } else {
            self.observed_variance += (deviation * deviation - self.observed_variance) / OVERFLOW_DISPERSION_SMOOTHING;
            self.expected_variance += (cycle_expected - self.expected_variance) / OVERFLOW_DISPERSION_SMOOTHING;
        }
        self.compared_cycles = self.compared_cycles.saturating_add(1);
        let independent = spread * OVERFLOW_SCALE as i64 / self.compare_calm_packets.max(1) as i64 + spread * OVERFLOW_SCALE as i64 / self.compare_cruise_packets.max(1) as i64;
        let dispersion = (self.observed_variance.saturating_mul(1000) / self.expected_variance.max(1)).max(1000);
        let standard_error = isqrt((independent / 1000).saturating_mul(dispersion).max(0) as u64) as i64;
        self.overflowing = self.compared_cycles >= OVERFLOW_MIN_CYCLES && excess > OVERFLOW_EXCESS_PPM + 2 * standard_error;
    }

    pub(crate) fn on_calm_outcome(&mut self, lost: bool, trusted: bool, foreign: bool) {
        self.period_calm_packets = self.period_calm_packets.saturating_add(1);
        self.period_calm_lost = self.period_calm_lost.saturating_add(lost as u32);
        if !trusted && !(foreign && !lost) {
            return;
        }
        self.calm_samples += 1;
        self.calm_losses += lost as u32;
        if self.calm_samples >= CALM_SAMPLE_WINDOW {
            self.calm_samples /= 2;
            self.calm_losses /= 2;
        }
        self.update_random_loss();
    }

    pub(crate) fn undo_calm_loss(&mut self) {
        self.calm_losses = self.calm_losses.saturating_sub(1);
        self.update_random_loss();
    }

    fn excess_loss_threshold(&self) -> u64 {
        let calm = self.compare_calm_losses * 1_000_000 / self.compare_calm_packets.max(1);
        let p = if self.overflowing { (self.random_loss_ppm as u64).max(calm) } else { self.random_loss_ppm as u64 };
        let samples = self.calm_samples.max(1) as u64;
        let standard_error = isqrt(p * (1_000_000 - p.min(1_000_000)) / samples);
        p + p / 4 + EXCESS_LOSS_PPM + 2 * standard_error
    }

    fn update_random_loss(&mut self) {
        let samples = self.calm_samples.max(CALM_SAMPLE_FLOOR) as u64;
        self.random_loss_ppm = ((self.calm_losses as u64 * 1_000_000 / samples) as u32).min(MAX_RANDOM_LOSS_PPM);
    }

    pub(crate) fn set_fair_share(&mut self, packet_bytes: u64) {
        self.fair_packet = packet_bytes.max(FAIR_UNIT_BYTES);
    }

    pub(crate) fn set_max_cwnd(&mut self, max_cwnd: u64) {
        self.max_cwnd = max_cwnd;
        self.initial_cwnd = self.initial_cwnd.min(max_cwnd);
        self.min_cwnd = self.min_cwnd.min(max_cwnd);
    }

    pub(crate) fn restart(&mut self) {
        let mut fresh = Self::new(self.initial_cwnd, self.min_cwnd, self.max_cwnd, Some(self.initial_rate), self.probe_sender_limited);
        fresh.fair_packet = self.fair_packet;
        fresh.low_queue = self.low_queue;
        fresh.rate_limits_found = self.rate_limits_found;
        *self = fresh;
    }

    fn update_fair_window(&mut self, now_us: u64, bytes_in_flight: u64, app_limited: bool) {
        if self.fair_packet == 0 {
            return;
        }
        let floor = self.fair_packet * FAIR_MIN_PACKETS;
        if self.fair_cwnd == 0 {
            if self.fair_round_lost == 0 {
                return;
            }
            self.fair_cwnd = self.bdp().max(floor);
            self.fair_w_max = bytes_in_flight.clamp(self.fair_cwnd, self.fair_cwnd.saturating_mul(2));
            self.fair_epoch = now_us;
            self.fair_settle_rounds = FAIR_SETTLE_ROUNDS;
            return;
        }
        if self.fair_settle_rounds > 0 {
            self.fair_settle_rounds -= 1;
            return;
        }
        if self.fair_round_lost > 0 {
            self.fair_w_max = self.fair_cwnd;
            self.fair_cwnd = (self.fair_cwnd.saturating_mul(FAIR_BETA) / 1000).max(floor);
            self.fair_epoch = now_us;
        } else if !app_limited {
            let w_max = self.fair_w_max / self.fair_packet;
            let k_ms = icbrt(w_max.saturating_mul(FAIR_K_FACTOR)) as i128;
            let elapsed_ms = (now_us.saturating_sub(self.fair_epoch) / 1000) as i128;
            let offset = elapsed_ms - k_ms;
            let target = (w_max as i128 + offset * offset * offset * 4 / 10_000_000_000).max(0) as u64;
            let steady = self.fair_cwnd + (self.fair_packet * 53 / 100).min(self.fair_cwnd / FAIR_SMALL_WINDOW_DIVISOR);
            self.fair_cwnd = target.saturating_mul(self.fair_packet).clamp(steady, steady.max(self.fair_cwnd.saturating_mul(3) / 2)).min(self.max_cwnd);
        }
    }

    pub(crate) fn cwnd(&self) -> u64 {
        if self.recovering {
            return if self.long_outage {
                self.min_cwnd / 2
            } else {
                self.min_cwnd.saturating_mul(SHORT_OUTAGE_CWND_FACTOR).min(self.max_cwnd)
            };
        }
        if self.btl_bw == 0 {
            return if self.probe_sender_limited { self.max_cwnd } else { self.initial_cwnd };
        }
        if self.fair_cwnd > 0 {
            return self.fair_cwnd.min(self.max_cwnd);
        }
        if self.mode == Mode::ProbeRtt {
            return (self.bdp() / 2).max(self.min_cwnd / 4);
        }
        let gain = if self.mode == Mode::Startup {
            self.startup_gain()
        } else if self.low_queue && self.mode == Mode::ProbeBw {
            LOW_QUEUE_CWND_GAIN.max(self.cycle_gain())
        } else if self.low_queue {
            LOW_QUEUE_CWND_GAIN
        } else {
            CWND_GAIN
        };
        let spare_window = self.window_limited
            && self.mode == Mode::ProbeBw
            && self.window_is_the_limit()
            && self.clean_rounds >= SPARE_WINDOW_CLEAN_ROUNDS;
        let cap = if spare_window { self.max_cwnd.saturating_mul(WINDOW_LIMITED_CWND_CAP) / 1000 } else { self.max_cwnd };
        let aggregation = if self.low_queue && !self.queue_is_building() { self.extra_acked() } else { 0 };
        let cwnd = (self.bdp().saturating_mul(gain) / 1000 + aggregation).clamp(self.min_cwnd, cap);
        if self.in_burst_train() { cwnd.max(self.initial_cwnd.min(cap)) } else { cwnd }
    }

    fn capacity_unmeasured(&self) -> bool {
        self.mode == Mode::Startup && !self.backlog_measured
    }

    fn in_burst_train(&self) -> bool {
        self.burst_train_sent > 0 && self.burst_train_sent < self.initial_cwnd && self.capacity_unmeasured()
    }

    fn pacing_rate(&self) -> u64 {
        if self.btl_bw == 0 {
            return if self.first_flight_sent < self.initial_cwnd || !self.probe_sender_limited { self.initial_rate.max(FIRST_FLIGHT_RATE) } else { FIRST_FLIGHT_TRICKLE_RATE };
        }
        if self.in_burst_train() {
            return self.initial_rate.max(FIRST_FLIGHT_RATE);
        }
        let gain = match self.mode {
            Mode::Startup => return self.startup_rate(),
            Mode::Drain => DRAIN_GAIN,
            Mode::ProbeBw if PROBE_CYCLE[self.cycle_index] == 1000 && self.queue_is_building() => QUEUE_DRAIN_GAIN,
            Mode::ProbeBw if PROBE_CYCLE[self.cycle_index] == 1000 && self.low_queue => LOW_QUEUE_CRUISE_GAIN,
            Mode::ProbeBw if PROBE_CYCLE[self.cycle_index] == 1000 && self.gentle_probes > 0 => HEADROOM_CRUISE_GAIN,
            Mode::ProbeBw if self.is_below_capacity() && self.window_bound_with_room() => 1000,
            Mode::ProbeBw if self.settled_window_limited() => {
                WINDOW_LIMITED_CALM_GAIN
            }
            Mode::ProbeBw => self.cycle_gain(),
            Mode::ProbeRtt => 1000,
        };
        let boost = self.window_limited && self.mode != Mode::Drain && (!self.is_below_capacity() || self.window_bound_with_room());
        let room_gain = if self.window_bound_with_room() { WINDOW_ROOM_GAIN } else { WINDOW_LIMITED_GAIN };
        let gain = if boost { gain.max(room_gain) } else { gain };
        let rate = (self.path_rate().saturating_mul(gain) / 1000).max(1);
        let rate = if self.is_rate_limited() { rate.min(self.rate_cap) } else { rate };
        let recent = self.busy_round_rates.iter().sum::<u64>() / DELIVERY_ROUNDS as u64;
        let window_rate = self.max_cwnd.saturating_mul(1_000_000) / self.min_rtt_us.max(1);
        let limited_elsewhere = recent >= MIN_LIMITER_EVIDENCE_RATE && recent < self.btl_bw / 2 && recent < window_rate / 2;
        let delivering = match (limited_elsewhere, self.app_idle_estimate) {
            (false, _) => u64::MAX,
            (true, true) => self.btl_bw / 2,
            (true, false) => recent * 3 / 4,
        };
        let rate = if self.is_below_capacity() && recent > 0 && !self.settled_window_limited() { rate.min(delivering) } else { rate };
        if self.probe_sender_limited && self.app_idle_estimate && self.rate_cap == 0
            && self.mode != Mode::Drain && self.mode != Mode::ProbeRtt && !self.is_below_capacity() && !self.queue_is_building()
        {
            rate.max(self.initial_rate.min(self.initial_cwnd.saturating_mul(1_000_000) / self.min_rtt_us.max(1)))
        } else {
            rate
        }
    }

    pub(crate) fn initial_window_bytes(&self) -> u64 {
        self.initial_cwnd
    }

    pub(crate) fn bandwidth_estimate(&self) -> u64 {
        self.btl_bw
    }

    pub(crate) fn random_loss_ppm(&self) -> u32 {
        self.random_loss_ppm
    }

    pub(crate) fn rtt_jitter_us(&self) -> u64 {
        self.rtt_jitter_us
    }

    pub(crate) fn min_rtt_us(&self) -> u64 {
        self.min_rtt_us
    }

    fn startup_rate(&self) -> u64 {
        if self.train_found_bottleneck() {
            let rate = self.path_rate().saturating_mul(PROBE_CYCLE[0]) / 1000;
            return if self.rate_cap > 0 { rate.min(self.rate_cap) } else { rate };
        }
        let gain = self.startup_gain();
        let measured = self.path_rate().saturating_mul(gain) / 1000;
        let floor = self.initial_cwnd.saturating_mul(1_000_000).saturating_mul(gain) / 1000 / self.min_rtt_us.max(1);
        let rate = measured.max(floor);
        let sender_limited = self.probe_sender_limited && self.btl_bw >= self.initial_rate * 9 / 10
            && self.bdp() >= self.initial_cwnd.saturating_mul(TRAIN_BDP_RATIO) && !self.queue_is_building();
        let rate = if sender_limited { rate.max(self.initial_rate.saturating_mul(TRAIN_PACING_HEADROOM)) } else { rate };
        if self.rate_cap > 0 { rate.min(self.rate_cap) } else { rate }
    }

    fn startup_gain(&self) -> u64 {
        if self.low_queue { LOW_QUEUE_STARTUP_GAIN } else { STARTUP_GAIN }
    }

    fn train_found_bottleneck(&self) -> bool {
        self.train_bottleneck > 0 && self.btl_bw <= self.train_bottleneck.saturating_mul(FULL_BW_GROWTH) / 1000
    }

    pub(crate) fn can_send(&mut self, now_us: u64) -> bool {
        let ready = self.next_send_at <= now_us + PACING_QUANTUM_US;
        self.pacing_behind |= !ready;
        ready
    }

    pub(crate) fn stop_pacing_catch_up(&mut self) {
        self.pacing_behind = false;
    }

    pub(crate) fn next_send_wake(&self) -> u64 {
        self.next_send_at.saturating_sub(PACING_QUANTUM_US)
    }

    pub(crate) fn on_sent(&mut self, now_us: u64, bytes: u64, backlog: u64) -> bool {
        if self.btl_bw == 0 && self.first_flight_sent == 0 {
            self.period_started = now_us;
        }
        let candidate = self.btl_bw > 0 && self.capacity_unmeasured() && backlog > 0;
        if candidate && self.burst_train_sent > 0 && now_us.saturating_sub(self.burst_train_at) > self.min_rtt_us.max(1) {
            self.burst_train_sent = 0;
        }
        let starts = self.burst_train_sent == 0 && backlog >= self.initial_cwnd;
        let train = candidate && self.burst_train_sent < self.initial_cwnd && (starts || self.burst_train_sent > 0);
        if train {
            if self.burst_train_sent == 0 {
                self.train_start = None;
            }
            self.burst_train_sent += bytes;
            self.burst_train_at = now_us;
        }
        self.round_sent = self.round_sent.saturating_add(bytes);
        self.on_sent_paced(now_us, bytes);
        train
    }

    fn on_sent_paced(&mut self, now_us: u64, bytes: u64) {
        let trickle_starts = self.btl_bw == 0 && self.first_flight_sent < self.initial_cwnd && self.first_flight_sent + bytes >= self.initial_cwnd;
        if self.btl_bw == 0 {
            self.first_flight_sent += bytes;
        }
        if trickle_starts {
            self.next_send_at = now_us + FIRST_FLIGHT_TRICKLE_DELAY_US;
            return;
        }
        let interval = bytes.saturating_mul(1_000_000) / self.pacing_rate();
        let earliest = if self.pacing_behind {
            now_us.saturating_sub(PACING_CATCH_UP_US)
        } else if self.low_queue {
            now_us.saturating_sub(interval * LOW_QUEUE_CATCH_UP_PACKETS)
        } else {
            now_us
        };
        self.next_send_at = self.next_send_at.max(earliest) + interval;
    }

    pub(crate) fn on_ack(&mut self, now_us: u64, sample: &RateSample, delivered: u64, bytes_in_flight: u64) {
        self.recovering = false;
        if self.btl_bw == 0 {
            self.next_send_at = self.next_send_at.min(now_us);
        }
        if sample.delivery_rate >= self.btl_bw {
            self.app_idle_estimate = sample.app_idle;
        }
        self.period_idle |= sample.app_idle;
        self.period_unsettled |= self.queue_is_building();
        self.period_startup |= self.mode == Mode::Startup;
        let silence = now_us.saturating_sub(self.last_ack_at);
        self.round_stalled |= self.last_ack_at > 0 && self.delivery_was_held(silence, sample.rtt_us);
        if self.last_ack_at > 0
            && self.min_rtt_us > 0
            && silence > (OUTAGE_SILENCE_RTTS * self.min_rtt_us).max(OUTAGE_SILENCE_MIN_US)
        {
            self.period_outage = true;
        }
        self.last_ack_at = now_us;
        let train_rate = self.train_rate(now_us, sample, delivered);
        let delivery_rate = sample.delivery_rate.max(train_rate);
        if (sample.train && train_rate > 0) || (!sample.train && !sample.app_limited) {
            self.backlog_measured = true;
        }
        self.sample_period(now_us, delivered);
        self.release_unconfirmed_cap(now_us, delivered);
        self.relax_rate_cap(now_us);
        let round_start = sample.prior_delivered >= self.next_round_delivered;
        self.update_ack_aggregation(now_us, delivered, round_start);
        let round_idle = self.round_idle || sample.app_idle;
        self.round_idle = round_idle && !round_start;
        self.window_hit |= sample.app_limited && !sample.app_idle;
        self.window_limited = (self.window_hit || self.window_hit_last_round) && self.bdp().saturating_mul(2) >= self.max_cwnd;
        if round_start {
            self.window_hit_last_round = core::mem::take(&mut self.window_hit);
            let round_delivered = delivered.saturating_sub(self.round_start_delivered);
            let outage = self.round_lost > round_delivered;
            let round_total = round_delivered + self.round_lost;
            if round_total > 0 {
                self.period_rounds = self.period_rounds.saturating_add(1);
                if self.round_lost.saturating_mul(1_000_000) >= self.excess_loss_threshold().saturating_mul(round_total) {
                    self.period_lossy_rounds = self.period_lossy_rounds.saturating_add(1);
                }
            }
            self.clean_rounds = if outage { 0 } else { self.clean_rounds.saturating_add(1) };
            self.outage_rounds = if outage { self.outage_rounds.saturating_add(1) } else { 0 };
            let round_elapsed = now_us.saturating_sub(self.round_started_at);
            if self.round_started_at > 0 && round_elapsed > 0 {
                self.round_loss_ppm = [if round_total > 0 { self.round_lost.saturating_mul(1_000_000) / round_total } else { 0 }, self.round_loss_ppm[0]];
                self.probe_bw_rounds = if self.mode == Mode::ProbeBw { self.probe_bw_rounds.saturating_add(1) } else { 0 };
                self.round_rates.rotate_right(1);
                self.round_count += 1;
                self.round_rates[0] = round_delivered.saturating_mul(1_000_000) / round_elapsed;
                self.round_send_rates = [self.round_sent.saturating_mul(1_000_000) / round_elapsed, self.round_send_rates[0]];
                if !round_idle {
                    self.busy_round_rates.rotate_right(1);
                    self.busy_round_rates[0] = self.round_rates[0];
                }
                self.update_fair_window(now_us, bytes_in_flight, sample.app_limited);
            }
            self.round_started_at = now_us;
            self.round_sent = 0;
            self.next_round_delivered = delivered;
            self.round_start_delivered = delivered;
            self.round_lost = 0;
            self.fair_round_lost = 0;
            self.saturated_rounds = if sample.app_limited { 0 } else { self.saturated_rounds.saturating_add(1) };
            if self.overflowing {
                self.compensation = self.compensation * COMPENSATION_CUT / 1000;
            } else {
                let step = (1000 * self.min_rtt_us / COMPENSATION_RESTORE_US).max(1);
                self.compensation = (self.compensation + step).min(1000);
            }
            if !sample.app_limited && (!outage || self.outage_rounds > OUTAGE_HOLD_ROUNDS) {
                self.round += 1;
                self.bw_samples[self.round % BW_WINDOW_ROUNDS] = 0;
            }
        }
        if !sample.app_limited || delivery_rate > self.btl_bw {
            let slot = &mut self.bw_samples[self.round % BW_WINDOW_ROUNDS];
            *slot = (*slot).max(delivery_rate);
        }
        let windowed_max = self.bw_samples.iter().copied().max().unwrap_or(0);
        if windowed_max > 0 {
            self.btl_bw = windowed_max;
        }

        let min_rtt_expired = now_us.saturating_sub(self.min_rtt_at) > MIN_RTT_WINDOW_US;
        if sample.rtt_us > 0 && (self.min_rtt_us == 0 || sample.rtt_us <= self.min_rtt_us || min_rtt_expired) {
            self.min_rtt_us = sample.rtt_us;
            self.min_rtt_at = now_us;
        }

        if round_start {
            self.last_round_min_rtt_us = self.round_min_rtt_us;
            self.recent_round_rtts[self.recent_round_index] = self.round_min_rtt_us;
            self.recent_round_index = (self.recent_round_index + 1) % RECENT_ROUNDS;
            self.check_queue_is_ours();
            if !self.queue_above(self.foreign_margin_us()) {
                self.foreign_queue = false;
            }
            self.last_round_stalled = core::mem::take(&mut self.round_stalled);
            self.stalled_rounds = if self.last_round_stalled { self.stalled_rounds.saturating_add(1) } else { 0 };
            self.round_min_rtt_us = u64::MAX;
            self.round_rtt_samples = 0;
            self.last_round_loaded = self.round_loaded;
            self.round_loaded = false;
        }
        if sample.rtt_us > 0 {
            self.round_loaded |= !sample.app_limited;
            if self.last_rtt_us > 0 {
                self.rtt_jitter_us = (self.rtt_jitter_us * 7 + sample.rtt_us.abs_diff(self.last_rtt_us)) / 8;
            }
            if sample.app_idle && self.min_rtt_us > 0 {
                let excess = sample.rtt_us.saturating_sub(self.min_rtt_us);
                self.idle_rtt_excess_us = if self.idle_rtt_samples == 0 { excess } else { (self.idle_rtt_excess_us * 3 + excess) / 4 };
                self.idle_rtt_samples = self.idle_rtt_samples.saturating_add(1);
            }
            self.rtt_avg_us = if self.rtt_avg_us == 0 { sample.rtt_us } else { (self.rtt_avg_us * 7 + sample.rtt_us) / 8 };
            self.last_rtt_us = sample.rtt_us;
            self.round_min_rtt_us = self.round_min_rtt_us.min(sample.rtt_us);
            self.round_rtt_samples += 1;
        }
        let jitter = self.rtt_jitter_us.max(self.idle_rtt_excess_us);
        let jitter_masks_queue = jitter.saturating_mul(3) > QUEUE_MARGIN_MAX_US && !sample.app_limited && self.full_bw_rounds == 0;
        let stalled = self.arrivals_stalled();
        if self.mode == Mode::Startup && !stalled && !jitter_masks_queue && self.queue_floor_loaded() && self.queue_is_building() {
            self.filled_pipe = true;
            if self.window_limited {
                self.enter_probe_bw(now_us);
            } else {
                self.mode = Mode::Drain;
            }
        }
        if self.mode == Mode::Startup && round_start && !sample.app_idle {
            if self.btl_bw >= self.full_bw.saturating_mul(FULL_BW_GROWTH) / 1000 {
                self.full_bw = self.btl_bw;
                self.full_bw_rounds = 0;
            } else if !stalled {
                self.full_bw_rounds += 1;
                if self.full_bw_rounds >= FULL_BW_ROUNDS {
                    self.filled_pipe = true;
                    if self.window_limited && !self.queue_is_building() {
                        self.enter_probe_bw(now_us);
                    } else {
                        self.mode = Mode::Drain;
                    }
                }
            }
        }
        if self.mode == Mode::Drain && bytes_in_flight <= self.bdp().max(self.min_cwnd) {
            self.enter_probe_bw(now_us);
        }
        if self.mode == Mode::ProbeBw && self.cycle_phase_done(now_us, sample, bytes_in_flight) {
            self.advance_cycle(now_us, true);
        }
        if min_rtt_expired && self.mode == Mode::ProbeBw && !sample.app_limited {
            self.mode = Mode::ProbeRtt;
            self.probe_rtt_until = now_us + PROBE_RTT_US;
        }
        if self.mode == Mode::ProbeRtt && now_us >= self.probe_rtt_until {
            self.min_rtt_at = now_us;
            if self.filled_pipe {
                self.enter_probe_bw(now_us);
            } else {
                self.mode = Mode::Startup;
            }
        }
    }

    fn train_rate(&mut self, now_us: u64, sample: &RateSample, delivered: u64) -> u64 {
        if (sample.prior_delivered != 0 && !sample.train) || self.mode != Mode::Startup {
            return 0;
        }
        let Some((at, base)) = self.train_start else {
            self.train_start = Some((now_us, delivered));
            return 0;
        };
        let bytes = delivered.saturating_sub(base);
        if bytes < self.min_cwnd {
            return 0;
        }
        let rate = bytes.saturating_mul(1_000_000) / now_us.saturating_sub(at).max(sample.send_span_us).max(1);
        if sample.train && rate.saturating_mul(10) < self.burst_train_rate().saturating_mul(8) {
            self.train_bottleneck = self.train_bottleneck.max(rate);
            return rate;
        }
        rate.min(self.initial_rate)
    }

    fn burst_train_rate(&self) -> u64 {
        self.initial_rate.max(FIRST_FLIGHT_RATE)
    }

    fn queue_is_building(&self) -> bool {
        self.queue_above(self.queue_margin_us())
    }

    fn queue_floor_loaded(&self) -> bool {
        if self.round_rtt_samples >= ROUND_RTT_SAMPLES { self.round_loaded } else { self.last_round_loaded }
    }

    fn queue_above(&self, margin_us: u64) -> bool {
        let floor = if self.round_rtt_samples >= ROUND_RTT_SAMPLES { self.round_min_rtt_us } else { self.last_round_min_rtt_us };
        floor != u64::MAX && floor >= self.base_rtt().saturating_add(margin_us)
    }

    fn queue_margin_us(&self) -> u64 {
        (self.min_rtt_us / 16).max(self.rtt_jitter_us * 3).clamp(QUEUE_MARGIN_MIN_US, QUEUE_MARGIN_MAX_US)
    }

    pub(crate) fn queue_is_foreign(&self) -> bool {
        (self.foreign_queue && self.queue_above(self.foreign_margin_us())) || self.overflowing
    }

    fn foreign_margin_us(&self) -> u64 {
        (self.min_rtt_us / 32).max(self.rtt_jitter_us * 3).clamp(FOREIGN_MARGIN_MIN_US, QUEUE_MARGIN_MAX_US)
    }

    fn start_calm_watch(&mut self) {
        self.phase_cycle += 1;
        let floor = self.last_round_min_rtt_us;
        self.calm_entry_queue_us = if floor == u64::MAX { 0 } else { floor.saturating_sub(self.base_rtt()) };
        self.calm_watch = true;
    }

    fn finish_calm_watch(&mut self) {
        if core::mem::take(&mut self.calm_watch) {
            self.foreign_queue = self.calm_entry_queue_us >= self.foreign_margin_us();
        }
    }

    fn cycle_phase_done(&self, now_us: u64, sample: &RateSample, bytes_in_flight: u64) -> bool {
        let gain = self.cycle_gain();
        let full_length = now_us.saturating_sub(self.cycle_started) >= self.min_rtt_us;
        if gain > 1000 {
            let lost_enough = !self.low_queue && self.probe_lost > 0 && now_us.saturating_sub(self.cycle_started) >= self.min_rtt_us * PROBE_LOSS_RTTS;
            return full_length && (sample.app_limited || lost_enough || bytes_in_flight >= self.bdp().saturating_mul(gain) / 1000);
        }
        if gain < 1000 {
            let no_loss = self.random_loss_ppm == 0 && self.period_lost == 0;
            return full_length || (no_loss && bytes_in_flight <= self.bdp());
        }
        full_length
    }

    fn small_window(&self) -> bool {
        self.max_cwnd <= self.initial_cwnd.saturating_mul(2)
    }

    fn enter_probe_bw(&mut self, now_us: u64) {
        self.mode = Mode::ProbeBw;
        let calm_rounds = self.round_loss_ppm.iter().all(|&loss| loss < SKIP_CALM_MAX_LOSS_PPM);
        self.cycle_index = if self.small_window() && self.window_limited && calm_rounds { 2 } else { 1 };
        self.probe_base_bw = 0;
        if PROBE_CYCLE[self.cycle_index] < 1000 {
            self.start_calm_watch();
        } else {
            self.phase_cycle += 1;
        }
        self.cycle_started = now_us;
    }

    pub(crate) fn on_timeout(&mut self, now_us: u64, consecutive: u32, long_outage: bool) {
        self.long_outage = long_outage;
        if self.mode == Mode::ProbeBw && PROBE_CYCLE[self.cycle_index] < 1000 && self.app_idle_estimate {
            self.advance_cycle(now_us, false);
        }
        self.clean_rounds = 0;
        self.recovering = consecutive >= RECOVERY_TIMEOUTS;
        if consecutive >= PATH_CHANGE_TIMEOUTS {
            self.bw_samples = [0; BW_WINDOW_ROUNDS];
            self.btl_bw = 0;
            self.min_rtt_us = 0;
            self.round_min_rtt_us = u64::MAX;
            self.last_round_min_rtt_us = u64::MAX;
            self.recent_round_rtts = [u64::MAX; RECENT_ROUNDS];
            self.round_rtt_samples = 0;
            self.full_bw = 0;
            self.full_bw_rounds = 0;
            self.filled_pipe = false;
            self.mode = Mode::Startup;
            self.compare_calm_packets = 0;
            self.compare_calm_losses = 0;
            self.compare_cruise_packets = 0;
            self.compare_cruise_losses = 0;
            self.compared_cycles = 0;
            self.overflowing = false;
            self.compensation = 1000;
            self.probe_streak = 0;
            self.queued_probes = 0;
            self.probe_base_bw = 0;
            self.probe_base_gain = 1000;
            self.low_queue_probe_step = LOW_QUEUE_PROBE_GAIN - 1000;
            self.low_queue_probe_bw = 0;
            self.round_stalled = false;
            self.last_round_stalled = false;
            self.stalled_rounds = 0;
        }
    }
}

fn icbrt(value: u64) -> u64 {
    let (mut low, mut high) = (0u64, 1u64 << 21);
    while low + 1 < high {
        let middle = (low + high) / 2;
        if middle.saturating_mul(middle).saturating_mul(middle) <= value {
            low = middle;
        } else {
            high = middle;
        }
    }
    low
}

fn isqrt(value: u64) -> u64 {
    if value < 2 {
        return value;
    }
    let mut x = value;
    let mut y = x.div_ceil(2);
    while y < x {
        x = y;
        y = (x + value / x) / 2;
    }
    x
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_change_timeouts_forget_probe_history_of_the_old_path() {
        let mut bbr = Bbr::new(10 * 1200, 4 * 1200, 1 << 20, None, false);
        bbr.probe_streak = 3;
        bbr.queued_probes = 2;
        bbr.probe_base_bw = 5_000_000;
        bbr.probe_base_gain = 1500;
        bbr.low_queue_probe_step = 400;
        bbr.low_queue_probe_bw = 4_000_000;
        bbr.round_stalled = true;
        bbr.last_round_stalled = true;
        bbr.stalled_rounds = 2;

        bbr.on_timeout(1_000_000, PATH_CHANGE_TIMEOUTS, false);

        assert!(bbr.mode == Mode::Startup);
        assert_eq!((bbr.probe_streak, bbr.queued_probes, bbr.probe_base_bw, bbr.probe_base_gain), (0, 0, 0, 1000));
        assert_eq!((bbr.low_queue_probe_step, bbr.low_queue_probe_bw), (LOW_QUEUE_PROBE_GAIN - 1000, 0));
        assert_eq!((bbr.round_stalled, bbr.last_round_stalled, bbr.stalled_rounds), (false, false, 0));
    }

    fn probing_bbr() -> Bbr {
        let mut bbr = Bbr::new(10 * 1200, 4 * 1200, 1 << 20, None, false);
        bbr.mode = Mode::ProbeBw;
        bbr.probe_base_bw = 1_000_000;
        bbr.probe_base_gain = 1250;
        bbr.btl_bw = 2_000_000;
        bbr
    }

    #[test]
    fn queued_probe_cooldown_blocks_paid_probe_streaks() {
        let mut bbr = probing_bbr();
        bbr.queued_probes = 3;
        bbr.cycle_index = PROBE_VERDICT_PHASE;
        bbr.judge_probe();
        assert_eq!((bbr.probe_streak, bbr.cycle_index), (0, PROBE_VERDICT_PHASE));
        bbr.cycle_index = 0;
        assert_eq!(bbr.cycle_gain(), PROBE_CYCLE[0]);

        bbr.queued_probes = 0;
        bbr.judge_probe();
        assert_eq!((bbr.probe_streak, bbr.cycle_index), (1, 0));
        assert_eq!(bbr.cycle_gain(), PROBE_CYCLE[0] + PROBE_STREAK_STEP);
    }

    #[test]
    fn excess_probe_loss_ends_a_paid_probe_streak_and_is_settled_at_the_next_cycle() {
        let mut bbr = probing_bbr();
        bbr.cycle_index = PROBE_VERDICT_PHASE - 1;
        bbr.probe_total = PROBE_MIN_PACKETS;
        bbr.probe_lost = PROBE_MIN_PACKETS;
        bbr.advance_cycle(1_000, true);
        assert_eq!((bbr.cycle_index, bbr.probe_streak), (PROBE_VERDICT_PHASE, 0));
        while bbr.cycle_index != 0 {
            bbr.advance_cycle(2_000, true);
        }
        assert_eq!((bbr.probe_total, bbr.probe_lost), (0, 0));
        assert_eq!(bbr.gentle_probes, GENTLE_PROBES);
        assert_eq!(bbr.cycle_gain(), GENTLE_PROBE_GAIN);
        assert_eq!(bbr.probe_base_gain, GENTLE_PROBE_GAIN);
    }

    #[test]
    fn paid_probe_restart_runs_the_cycle_start_bookkeeping() {
        let mut bbr = probing_bbr();
        bbr.cycle_index = PROBE_VERDICT_PHASE - 1;
        bbr.gentle_probes = 0;
        bbr.queued_probes = 0;
        bbr.advance_cycle(1_000, true);
        assert_eq!((bbr.cycle_index, bbr.probe_streak), (0, 1));
        assert_eq!(bbr.probe_base_bw, bbr.btl_bw);
        assert_eq!(bbr.probe_base_gain, PROBE_CYCLE[0] + PROBE_STREAK_STEP);
    }

    #[test]
    fn timeout_drain_skip_still_judges_the_probe() {
        let mut bbr = probing_bbr();
        bbr.btl_bw = 1_000_000;
        bbr.probe_streak = 2;
        bbr.cycle_index = PROBE_VERDICT_PHASE - 1;
        bbr.calm_watch = true;
        bbr.app_idle_estimate = true;
        bbr.on_timeout(1_000, 1, false);
        assert_eq!(bbr.cycle_index, PROBE_VERDICT_PHASE);
        assert_eq!(bbr.probe_streak, 0);
        assert!(!bbr.calm_watch);
    }

    #[test]
    fn entering_probe_bw_without_a_probe_never_credits_a_paid_probe() {
        let mut bbr = probing_bbr();
        bbr.probe_base_bw = 5_000_000;
        bbr.btl_bw = 9_000_000;
        bbr.enter_probe_bw(1_000);
        assert_eq!(bbr.probe_base_bw, 0);
        bbr.cycle_index = PROBE_VERDICT_PHASE - 1;
        bbr.queued_probes = 0;
        bbr.probe_streak = 0;
        bbr.advance_cycle(2_000, true);
        assert_eq!((bbr.cycle_index, bbr.probe_streak), (PROBE_VERDICT_PHASE, 0));
    }
}
