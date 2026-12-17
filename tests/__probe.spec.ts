import { describe, it } from 'vitest'
import { renderMarkdown } from '../src/client/markdown-core.ts'

const ANSWER = String.raw`## 直接结论

- **训练时**：可训练网络是时间相关向量场 \(v_t(x;\theta)\)。它的输入是时间 \(t\) 和条件路径上的样本 \(x=\psi_t(x_0)=\sigma_t(x_1)x_0+\mu_t(x_1)\)，输出是预测向量场 \(\hat v_t=v_t(x;\theta)\in\mathbb R^d\)。

- **推理采样时**：输入初始噪声 \(x_0\sim\mathcal N(0,I)\)，用 ODE solver 在 \(t\in[0,1]\) 上解
  \[
  \frac{d}{dt}\phi_t(x)=v_t(\phi_t(x)),\qquad \phi_0(x)=x.
  \]
  ODE solver 每一步把当前状态 \(\phi_t\) 和时间 \(t\) 送入网络。

构造增广反向 ODE：
\[
\frac{d}{ds}
\begin{bmatrix}
\phi_{1-s}(x)\\
f(1-s)
\end{bmatrix}
=
\begin{bmatrix}
-v_{1-s}(\phi_{1-s}(x))\\
\operatorname{div}\bigl(v_{1-s}(\phi_{1-s}(x))\bigr)
\end{bmatrix},
\]
初值
\[
\begin{bmatrix}
\phi_1(x)\\
f(1)
\end{bmatrix}
=
\begin{bmatrix}
x_1\\
0
\end{bmatrix}.
\]
`

describe('md render probe', () => {
  it('prints', () => {
    const html = renderMarkdown(ANSWER)
    console.log('\n===== HTML =====\n' + html + '\n===== END =====')
    console.log('katex spans:', (html.match(/katex/g) || []).length)
    console.log('literal backslash-paren:', (html.match(/\\\(/g) || []).length)
    console.log('literal backslash-bracket:', (html.match(/\\\[/g) || []).length)
    console.log('h1/h2 tags:', (html.match(/<h[12]>/g) || []).length)
  })
})
