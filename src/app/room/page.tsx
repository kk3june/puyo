import type { Metadata } from 'next';
import Room from '@/components/Room';
export const metadata: Metadata = { title: '친구 대전 방 — PUYO ROOM', description: '최대 6명이 개인전이나 팀전으로 연쇄를 주고받는 친구 대전 방.' };
export default function RoomPage() { return <Room />; }
