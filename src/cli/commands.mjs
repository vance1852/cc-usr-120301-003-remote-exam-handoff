/**
 * HTTP 命令适配：把 JSON args 对象映射为聚合方法的位置参数。
 * 领域层保持显式位置参数（便于直接编程调用与测试），
 * 传输层在此集中处理对象解构，白名单外命令不可达。
 */
export function dispatchCommand(session, command, args) {
  switch (command) {
    case "join":
      return session.join(args.actorId, args.role, args.label);
    case "pairDevice":
      return session.pairDevice(args);
    case "startObservation":
      return session.startObservation(args.actorId, args.reason, args.detail);
    case "ingest":
      return session.ingest(args);
    case "recordTransportGap":
      return session.recordTransportGap(args);
    case "requestRetest":
      return session.requestRetest(args);
    case "startRetest":
      return session.startRetest(args.actorId, args.requestId);
    case "fulfillRetest":
      return session.fulfillRetest(args.actorId, args.requestId, args.materialId, args.note);
    case "cancelRetest":
      return session.cancelRetest(args.actorId, args.requestId, args.reason);
    case "markMaterial":
      return session.markMaterial(args.actorId, args.materialId, args.mark, args.reason);
    case "confirmObservation":
      return session.confirmObservation(args.actorId, args.materialId, args.note);
    case "recordNote":
      return session.recordNote(args);
    case "initiateHandoff":
      return session.initiateHandoff(args);
    case "acceptHandoff":
      return session.acceptHandoff(args.actorId);
    case "end":
      return session.end(args.actorId, args.reason);
    default:
      return null;
  }
}

export const COMMANDS = [
  "join",
  "pairDevice",
  "startObservation",
  "ingest",
  "recordTransportGap",
  "requestRetest",
  "startRetest",
  "fulfillRetest",
  "cancelRetest",
  "markMaterial",
  "confirmObservation",
  "recordNote",
  "initiateHandoff",
  "acceptHandoff",
  "end",
];
