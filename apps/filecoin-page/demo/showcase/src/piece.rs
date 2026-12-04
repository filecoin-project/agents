/// The smallest power of two that holds `size` bytes after Fr32 padding.
pub fn padded_piece_size(size: u64) -> u64 {
    let unpadded = size + size / 127;
    unpadded.next_power_of_two().max(128)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rounds_up() {
        assert_eq!(padded_piece_size(1), 128);
        assert_eq!(padded_piece_size(1_000_000), 1_048_576);
    }
}
