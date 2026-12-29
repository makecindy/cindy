const MAX_SCROLL_DELTA: f64 = 2000.0;
const PIXELS_PER_NOTCH: f64 = 100.0;
const WHEEL_DELTA: f64 = 120.0;

#[derive(Default)]
pub struct ScrollAccumulator {
    rest_x: f64,
    rest_y: f64,
}

impl ScrollAccumulator {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reset(&mut self) {
        self.rest_x = 0.0;
        self.rest_y = 0.0;
    }

    pub fn step(&mut self, dx: f64, dy: f64) -> (i32, i32) {
        (
            Self::accumulate(&mut self.rest_x, dx),
            Self::accumulate(&mut self.rest_y, dy),
        )
    }

    fn accumulate(rest: &mut f64, delta: f64) -> i32 {
        if !delta.is_finite() || delta == 0.0 {
            return 0;
        }
        let clamped = delta.clamp(-MAX_SCROLL_DELTA, MAX_SCROLL_DELTA);
        if *rest != 0.0 && clamped.signum() != rest.signum() {
            *rest = 0.0;
        }
        let scaled = *rest + clamped * WHEEL_DELTA;
        let units = (scaled / PIXELS_PER_NOTCH).trunc();
        *rest = scaled - units * PIXELS_PER_NOTCH;
        units as i32
    }
}

#[cfg(test)]
mod tests {
    use super::ScrollAccumulator;

    #[test]
    fn maps_single_chromium_notch_to_exact_win32_wheel_delta() {
        let mut acc = ScrollAccumulator::new();
        assert_eq!(acc.step(0.0, 100.0), (0, 120));
        assert_eq!(acc.step(0.0, -100.0), (0, -120));
        assert_eq!(acc.step(100.0, 0.0), (120, 0));
        assert_eq!(acc.step(-100.0, 0.0), (-120, 0));
    }

    #[test]
    fn accumulates_fractional_and_small_pixel_ticks_without_drift() {
        let mut acc = ScrollAccumulator::new();
        let half_steps: Vec<i32> = (0..5).map(|_| acc.step(0.0, 0.5).1).collect();
        assert_eq!(half_steps, vec![0, 1, 0, 1, 1]);
        assert_eq!(half_steps.into_iter().sum::<i32>(), 3);

        acc.reset();
        let one_px: Vec<i32> = (0..5).map(|_| acc.step(1.0, 1.0).1).collect();
        assert_eq!(one_px, vec![1, 1, 1, 1, 2]);
        assert_eq!(one_px.into_iter().sum::<i32>(), 6);
    }

    #[test]
    fn discards_opposite_sign_remainder_immediately_on_direction_reversal() {
        let mut acc = ScrollAccumulator::new();
        assert_eq!(acc.step(0.0, 0.5), (0, 0));
        assert_eq!(acc.step(0.0, -0.5), (0, 0));
        assert_eq!(acc.step(0.0, -0.5), (0, -1));
    }

    #[test]
    fn preserves_other_axis_remainder_and_clears_both_on_reset() {
        let mut acc = ScrollAccumulator::new();
        assert_eq!(acc.step(0.5, 0.0), (0, 0));
        assert_eq!(acc.step(0.0, 10.0), (0, 12));
        assert_eq!(acc.step(0.5, 0.0), (1, 0));

        assert_eq!(acc.step(0.5, 0.5), (0, 0));
        acc.reset();
        assert_eq!(acc.step(0.5, 0.5), (0, 0));
    }

    #[test]
    fn clamps_extremes_and_ignores_non_finite_values() {
        let mut acc = ScrollAccumulator::new();
        assert_eq!(acc.step(9999.0, -9999.0), (2400, -2400));
        assert_eq!(acc.step(f64::NAN, f64::INFINITY), (0, 0));
        assert_eq!(acc.step(f64::NEG_INFINITY, -0.0), (0, 0));
        assert_eq!(acc.step(0.0, 100.0), (0, 120));
    }
}
