pub fn modifier_bit(vk: u32) -> u32 {
    match vk {
        0x10 => 1 << 0,
        0xA0 => 1 << 1,
        0xA1 => 1 << 2,
        0x11 => 1 << 3,
        0xA2 => 1 << 4,
        0xA3 => 1 << 5,
        0x12 => 1 << 6,
        0xA4 => 1 << 7,
        0xA5 => 1 << 8,
        0x5B => 1 << 9,
        0x5C => 1 << 10,
        _ => 0,
    }
}

pub fn other_key_slot(vk: u32) -> Option<(usize, u64)> {
    if !is_trackable_other_key(vk) {
        return None;
    }
    Some((vk as usize / 64, 1 << (vk % 64)))
}

pub fn is_trackable_other_key(vk: u32) -> bool {
    vk < 256 && !is_mouse_button(vk) && modifier_bit(vk) == 0
}

pub fn apply_other_key(slots: &mut [u64; 4], vk: u32, down: bool) {
    let Some((index, bit)) = other_key_slot(vk) else {
        return;
    };
    if down {
        slots[index] |= bit;
    } else {
        slots[index] &= !bit;
    }
}

pub fn seed_other_key_slots(target_vk: u32, is_down: impl Fn(u32) -> bool) -> [u64; 4] {
    let mut slots = [0u64; 4];
    for vk in 0u32..256 {
        if vk == target_vk || !is_trackable_other_key(vk) {
            continue;
        }
        if is_down(vk) {
            apply_other_key(&mut slots, vk, true);
        }
    }
    slots
}

pub fn any_slot_down(slots: &[u64; 4]) -> bool {
    slots.iter().any(|slot| *slot != 0)
}

fn is_mouse_button(vk: u32) -> bool {
    matches!(vk, 0x01..=0x06)
}

#[cfg(test)]
mod tests {
    use super::*;

    const VK_A: u32 = 0x41;
    const VK_F1: u32 = 0x70;
    const VK_F16: u32 = 0x7F;
    const VK_LSHIFT: u32 = 0xA0;
    const VK_LBUTTON: u32 = 0x01;

    #[test]
    fn seed_includes_already_held_ordinary_keys() {
        let slots = seed_other_key_slots(VK_F16, |vk| vk == VK_A);
        assert!(any_slot_down(&slots));
        let mut expected = [0u64; 4];
        apply_other_key(&mut expected, VK_A, true);
        assert_eq!(slots, expected);
    }

    #[test]
    fn seed_ignores_modifiers_mouse_and_the_target_key() {
        let slots =
            seed_other_key_slots(VK_F16, |vk| matches!(vk, VK_LSHIFT | VK_LBUTTON | VK_F16));
        assert!(!any_slot_down(&slots));
    }

    #[test]
    fn seed_tracks_other_function_keys() {
        let slots = seed_other_key_slots(VK_F16, |vk| vk == VK_F1);
        assert!(any_slot_down(&slots));
    }

    #[test]
    fn mouse_buttons_are_not_trackable_other_keys() {
        assert!(other_key_slot(VK_LBUTTON).is_none());
        assert!(other_key_slot(VK_A).is_some());
        assert!(other_key_slot(VK_LSHIFT).is_none());
    }
}

pub fn modifier_groups(physical: u32) -> u32 {
    [0b111, 0b111 << 3, 0b111 << 6, 0b11 << 9]
        .iter()
        .enumerate()
        .fold(0, |groups, (i, bits)| {
            groups | (u32::from(physical & bits != 0) << i)
        })
}

pub fn parse_accelerator(value: &str) -> Option<(u32, u32)> {
    let mut parts = value.rsplit('+');
    let key = parts.next()?;
    let groups = parts.try_fold(0, |mask, part| {
        Some(
            mask | match part {
                "Shift" => 1,
                "Ctrl" => 2,
                "Alt" => 4,
                "Super" => 8,
                _ => return None,
            },
        )
    })?;
    let vk = match key {
        "Backspace" => 8,
        "Tab" => 9,
        "Enter" => 13,
        "Esc" => 27,
        "Space" => 32,
        "Left" => 37,
        "Up" => 38,
        "Right" => 39,
        "Down" => 40,
        "Delete" => 46,
        _ if key.len() == 1 && key.as_bytes()[0].is_ascii_alphanumeric() => {
            key.as_bytes()[0].to_ascii_uppercase() as u32
        }
        _ => {
            let number = key.strip_prefix('F')?.parse::<u32>().ok()?;
            return (1..=24)
                .contains(&number)
                .then(|| (0x70 + number - 1, groups));
        }
    };
    (groups != 0).then_some((vk, groups))
}

#[test]
fn default_chord_requires_control_and_shift_on_either_side() {
    let (vk, required) = parse_accelerator("Ctrl+Shift+Space").unwrap();
    assert_eq!(vk, 32);
    let held = modifier_bit(0xa2) | modifier_bit(0xa1);
    assert_eq!(modifier_groups(held), required);
    assert_ne!(modifier_groups(held | modifier_bit(0xa4)), required);
    assert_ne!(modifier_groups(held & !modifier_bit(0xa1)), required);
    assert_eq!(parse_accelerator("Space"), None);
    assert_eq!(parse_accelerator("F16"), Some((0x7f, 0)));
}
