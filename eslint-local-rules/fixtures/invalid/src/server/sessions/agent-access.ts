export const settle = (work: () => Promise<void>) =>
  new Promise<void>(resolve => {
    void work().then(resolve)
  })
