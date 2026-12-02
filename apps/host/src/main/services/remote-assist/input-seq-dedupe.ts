/** Motion may arrive out of order. Reliable button events still apply in their own sequence. */
export class InputSeqDedupe {
  private lastPosition = -1
  private lastReliable = -1

  public isDuplicate(type: string, seq: number, positionedWheel = false): boolean {
    if (type === 'pointer-move') {
      if (seq <= this.lastPosition) return true
      this.lastPosition = seq
      return false
    }
    if (seq <= this.lastReliable) return true
    this.lastReliable = seq
    if (type === 'pointer-button' || positionedWheel) this.lastPosition = Math.max(this.lastPosition, seq)
    return false
  }
  public reset(): void {
    this.lastPosition = -1
    this.lastReliable = -1
  }
}
