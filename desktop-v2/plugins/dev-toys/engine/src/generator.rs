use crate::Output;
use rand::{
    rngs::{OsRng, StdRng},
    seq::SliceRandom,
    Rng, SeedableRng,
};

fn random_source() -> Result<StdRng, String> {
    StdRng::from_rng(OsRng).map_err(|_| "无法获取系统随机数，请稍后重试".to_string())
}

fn number(
    input: &str,
    default: usize,
    min: usize,
    max: usize,
    parameter: &str,
) -> Result<usize, String> {
    let input = input.trim();
    if input.is_empty() {
        return Ok(default);
    }
    input
        .parse()
        .ok()
        .filter(|value| (min..=max).contains(value))
        .ok_or_else(|| format!("{parameter}应为 {min} 到 {max} 之间的整数"))
}

pub(crate) fn uuids(input: &str, options: &str) -> Output {
    let count = number(input, 5, 1, 50, "UUID 数量")?;
    let (mut uppercase, mut compact) = (false, false);
    for flag in options.split_whitespace() {
        match flag {
            "upper" => uppercase = true,
            "compact" => compact = true,
            _ => return Err("UUID 选项可用 upper 和 compact，多个选项用空格分隔".into()),
        }
    }
    let mut rng = random_source()?;
    let mut ids = Vec::with_capacity(count);
    for _ in 0..count {
        let mut bytes: [u8; 16] = rng.gen();
        // RFC 9562 UUIDv4 version and variant bits.
        bytes[6] = bytes[6] & 0x0f | 0x40;
        bytes[8] = bytes[8] & 0x3f | 0x80;
        let mut id = hex::encode(bytes);
        if uppercase {
            id.make_ascii_uppercase();
        }
        if !compact {
            for pos in [20, 16, 12, 8] {
                id.insert(pos, '-');
            }
        }
        ids.push(id);
    }
    Ok(ids.join("\n"))
}

pub(crate) fn passwords(input: &str, options: &str) -> Output {
    let len = number(input, 16, 6, 48, "密码长度")?;
    let flags = match options.trim() {
        "" => "Aa1!-",
        flags if flags.chars().all(|c| "Aa1!-".contains(c)) => flags,
        _ => return Err("密码选项仅支持 A、a、1、! 和 -".into()),
    };
    let simple = flags.contains('-');
    let classes: Vec<&[u8]> = [
        (
            'A',
            if simple {
                "ABCDEFGHJKLMNPQRSTUVWXYZ"
            } else {
                "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
            },
        ),
        (
            'a',
            if simple {
                "abcdefghijkmnopqrstuvwxyz"
            } else {
                "abcdefghijklmnopqrstuvwxyz"
            },
        ),
        ('1', if simple { "23456789" } else { "0123456789" }),
        ('!', "!@#$%^&*()_+-=[]{}|;:,.<>?"),
    ]
    .into_iter()
    .filter(|(flag, _)| flags.contains(*flag))
    .map(|(_, alphabet)| alphabet.as_bytes())
    .collect();
    if classes.is_empty() {
        return Err("请至少选择一种密码字符类型".into());
    }

    let mut rng = random_source()?;
    let alphabet = classes.concat();
    let mut result = Vec::with_capacity(5);
    for _ in 0..5 {
        let mut password = Vec::with_capacity(len);
        for class in &classes {
            password.push(class[rng.gen_range(0..class.len())]);
        }
        while password.len() < len {
            password.push(alphabet[rng.gen_range(0..alphabet.len())]);
        }
        password.shuffle(&mut rng);
        result.push(password.into_iter().map(char::from).collect::<String>());
    }
    Ok(result.join("\n"))
}

pub(crate) fn rgb(input: &str) -> Result<[u8; 3], String> {
    let value = input.trim();
    let mut channels = [0; 3];
    hex::decode_to_slice(value.strip_prefix('#').unwrap_or(value), &mut channels)
        .map_err(|_| "请输入六位十六进制颜色，如 #6366f1")?;
    Ok(channels)
}

pub(crate) fn color(input: &str) -> Output {
    let channels = rgb(input)?;
    let [r, g, b] = channels.map(f64::from);
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let delta = max - min;
    let light = (max + min) / 510.;
    let (hue, sat) = if delta == 0. {
        (0., 0.)
    } else {
        let h = if max == r {
            ((g - b) / delta).rem_euclid(6.)
        } else if max == g {
            (b - r) / delta + 2.
        } else {
            (r - g) / delta + 4.
        };
        let s = delta / (255. - (max + min - 255.).abs());
        ((h * 60.).round(), (s * 100.).round())
    };
    let hex = hex::encode(channels);
    let l = (light * 100.).round();
    Ok(format!(
        "#{hex}\nrgb({r}, {g}, {b})\nhsl({hue}, {sat}%, {l}%)"
    ))
}
