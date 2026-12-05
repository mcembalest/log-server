// The demo has no PDFs; pdf.js is left out of its build (vite.demo.config.ts).
export default ""
export const GlobalWorkerOptions = { workerSrc: "" }
export const getDocument = () => {
  throw new Error("no PDFs in the demo")
}
