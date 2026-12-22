// 套件與語言模型的載入位置。全部只「下載到瀏覽器」，不會上傳任何成績資料。
// 學校網路若封鎖 jsDelivr，可把檔案放進儲存庫，再改成相對路徑（例如 "vendor/worker.min.js"）。
window.APP_CONFIG = {
  tesseract: {
    workerPath: "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js",
    corePath: "https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0",
    langPath: {
      chi_tra: "https://cdn.jsdelivr.net/npm/@tesseract.js-data/chi_tra@1.0.0/4.0.0_best_int",
      eng: "https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng@1.0.0/4.0.0_best_int"
    }
  },
  pdfWorker: "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js",
  pdfAssets: "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/"
};
