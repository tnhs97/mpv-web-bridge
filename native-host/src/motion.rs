// One Windows wheel detent matches Chatterino at its default 1x multiplier.
const DURATION: f64 = 0.140;
pub(crate) const NOTCH: f32 = 180.0;

#[derive(Default)]
pub struct Wheel {
    start: f64,
    distance: f64,
    // Initial tangent in points per animation duration.
    tangent: f64,
    delivered: f64,
    pending: f64,
    pub(crate) last: f64,
}

impl Wheel {
    // Cubic Hermite interpolation to the destination, arriving at rest.
    fn sample(&self, time: f64) -> (f64, f64) {
        let t = ((time - self.start) / DURATION).clamp(0., 1.);
        let u = 1. - t;
        let position = self.distance * t * t * (3. - 2. * t) + self.tangent * t * u * u;
        let velocity = 6. * self.distance * t * u + self.tangent * u * (1. - 3. * t);
        (position, velocity)
    }

    pub(crate) fn push(&mut self, time: f64, delta: f32) {
        if delta == 0. {
            return;
        }
        let delta = f64::from(delta);
        if self.distance * delta > 0. {
            let (position, velocity) = self.sample(time);
            // Carry motion since the previous paint, including multiple inputs in one frame.
            self.pending += position - self.delivered;
            self.distance += delta - position;
            // A tiny trackpad tick near the end of a large scroll can leave
            // too much velocity for the remaining distance. Keep it monotone.
            let limit = 3. * self.distance.abs();
            self.tangent = velocity.clamp(-limit, limit);
        } else {
            self.pending = 0.;
            self.distance = delta;
            self.tangent = delta;
        }
        self.delivered = 0.;
        self.start = time;
    }

    pub fn advance(&mut self, time: f64) -> f32 {
        self.last = time;
        let (position, _) = self.sample(time);
        let movement = std::mem::take(&mut self.pending) + position - self.delivered;
        self.delivered = position;
        if time - self.start >= DURATION {
            self.distance = 0.;
            self.tangent = 0.;
            self.delivered = 0.;
        }
        movement as f32
    }

    pub fn active(&self) -> bool {
        self.distance != 0.
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn distance_is_independent_of_frame_rate() {
        for hz in [30, 60, 144] {
            let mut w = Wheel::default();
            w.push(0., NOTCH);
            let steps: Vec<_> = (0..hz).map(|n| w.advance(n as f64 / hz as f64)).collect();
            assert!((steps.iter().sum::<f32>() - NOTCH).abs() < 0.001);
            assert!(steps.iter().all(|&d| d >= 0. && d < NOTCH * 0.4));
            assert_eq!(w.distance, 0.);
        }
    }
    #[test]
    fn bursts_keep_velocity_and_fractional_distance() {
        let mut w = Wheel::default();
        w.push(0., NOTCH);
        let mut total = w.advance(0.012);
        let velocity = w.sample(0.025).1;
        w.push(0.025, NOTCH);
        assert!((w.sample(0.025).1 - velocity).abs() < 1e-6);
        w.push(0.025, NOTCH * 0.25);
        for i in 3..=18 {
            let step = w.advance(i as f64 / 100.);
            assert!(step >= 0.);
            total += step;
        }
        assert!((total - 405.).abs() < 0.001);
        assert_eq!(w.distance, 0.);
    }
    #[test]
    fn fine_input_near_destination_does_not_overshoot() {
        let mut w = Wheel::default();
        w.push(0., -NOTCH);
        let mut total = w.advance(0.135);
        w.push(0.135, -0.25);
        for i in 136..=280 {
            let delta = w.advance(i as f64 / 1000.);
            assert!(delta <= 0.);
            total += delta;
        }
        assert!((total + NOTCH + 0.25).abs() < 0.001);
    }

    #[test]
    fn reversal_cancels_the_old_tail() {
        let mut w = Wheel::default();
        w.push(0., NOTCH);
        w.advance(0.02);
        w.push(0.02, -NOTCH);
        assert!(w.advance(0.03) < 0.);
    }
}
