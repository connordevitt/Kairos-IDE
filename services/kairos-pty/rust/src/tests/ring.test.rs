use super::*;

#[test]
fn evicts_but_never_past_a_pausing_pointer() {
    let dims = Dims { cols: 80, rows: 24 };
    let mut ring = Ring::new(300, dims);
    let chunk: Arc<[u8]> = vec![b'x'; 52].into();
    for _ in 0..3 {
        ring.append(EventKind::Output(chunk.clone()), u64::MAX);
    }
    assert_eq!((ring.oldest(), ring.head), (1, 3));
    ring.append(EventKind::Output(chunk.clone()), u64::MAX);
    assert_eq!(ring.oldest(), 2);
    ring.append(EventKind::Output(chunk), 1);
    assert_eq!(ring.oldest(), 2, "F1: seq 2 is protected");
    assert_eq!(ring.distance(2), 300);
}
