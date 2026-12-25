const SHORT_BACKOFF_STEPS: u32 = 2;
const SPARSE_BACKOFF_STEPS: u32 = 1;
const LONG_OUTAGE_TIMEOUTS: u32 = 8;
const MAX_BACKOFF_STEPS: u32 = 4;

pub(crate) struct RttEstimator {
    srtt_us: u64,
    rttvar_us: u64,
    latest_us: u64,
    has_sample: bool,
    initial_rto_us: u64,
    min_rto_us: u64,
    max_rto_us: u64,
    ack_delay_us: u64,
}

impl RttEstimator {
    pub(crate) fn new(initial_rto_us: u64, min_rto_us: u64, max_rto_us: u64, ack_delay_us: u64) -> Self {
        Self { srtt_us: 0, rttvar_us: 0, latest_us: 0, has_sample: false, initial_rto_us, min_rto_us, max_rto_us, ack_delay_us }
    }

    pub(crate) fn observe(&mut self, sample_us: u64) {
        self.latest_us = sample_us;
        if !self.has_sample {
            self.srtt_us = sample_us;
            self.rttvar_us = sample_us / 2;
            self.has_sample = true;
            return;
        }
        if sample_us < self.srtt_us / 2 {
            self.srtt_us = sample_us;
            self.rttvar_us = sample_us / 2;
            return;
        }
        let delta = self.srtt_us.abs_diff(sample_us);
        self.rttvar_us = (3 * self.rttvar_us + delta) / 4;
        self.srtt_us = (7 * self.srtt_us + sample_us) / 8;
    }

    pub(crate) fn srtt_us(&self) -> u64 {
        self.srtt_us
    }

    fn base_rto_us(&self) -> u64 {
        let rto = if self.has_sample {
            self.srtt_us + (4 * self.rttvar_us).max(1_000) + self.ack_delay_us
        } else {
            self.initial_rto_us
        };
        rto.max(self.min_rto_us)
    }

    pub(crate) fn timeout_us(&self, consecutive_timeouts: u32, long_outage: bool, sparse: bool) -> u64 {
        let base = self.base_rto_us();
        let ceiling = self.max_rto_us.max(base);
        let mut rto = base;
        let long = consecutive_timeouts >= LONG_OUTAGE_TIMEOUTS && long_outage;
        let short_steps = if sparse { SPARSE_BACKOFF_STEPS } else { SHORT_BACKOFF_STEPS };
        let steps = if !long { consecutive_timeouts.min(short_steps) } else { MAX_BACKOFF_STEPS };
        for _ in 0..steps {
            rto += rto / 2;
            if rto >= ceiling {
                return ceiling;
            }
        }
        rto
    }

    pub(crate) fn loss_delay_us(&self) -> u64 {
        self.srtt_us.max(self.latest_us) + self.rttvar_us.max(1_000)
    }
}
